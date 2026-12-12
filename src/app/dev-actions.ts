"use server";

// Dev team: website change requests, "waiting on client" items, client websites & AMC checks.
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth";
import { todayIST } from "@/lib/india-date";
import { managesClient } from "@/lib/am-access";
import { parseWaits, CHANGE_STATUS_KEYS, DEV_ROLES, DEV_LEADS, ACCOUNT_TEAM } from "@/lib/dev-work";
import { revalidatePath } from "next/cache";
import { saveUpload } from "@/lib/upload";

const s = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const isAdmin = (r: string) => r === "SUPER_ADMIN" || r === "SUB_ADMIN";

async function notify(userId: string | null | undefined, title: string, body: string, link: string, tone = "violet") {
  if (!userId) return;
  try { await prisma.notification.create({ data: { userId, title, body, link, tone } }); } catch { /* best-effort */ }
}
async function notifyRole(role: string, title: string, body: string, link: string, tone = "violet") {
  const users = await prisma.user.findMany({ where: { role, active: true }, select: { id: true } });
  await Promise.all(users.map((u) => notify(u.id, title, body, link, tone)));
}

// ---------- website change requests ----------

// Raised from the client page by the account team (or an admin / the Dev Head).
export async function createChangeRequest(fd: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const clientId = s(fd, "clientId");
  const title = s(fd, "title");
  if (!clientId || !title) return;
  const allowed = isAdmin(me.role) || me.role === "DEV_HEAD" || (ACCOUNT_TEAM.includes(me.role) && (me.role === "AM_HEAD" || (await managesClient(me.id, clientId))));
  if (!allowed) return;
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { name: true } });
  if (!client) return;
  const file = await saveUpload(fd.get("file"), "change-requests");
  await prisma.webChangeRequest.create({ data: { clientId, title, details: s(fd, "details"), dueDate: s(fd, "dueDate"), requestedById: me.id, ...file } });
  await notifyRole("DEV_HEAD", `Website change: ${client.name}`, `${title} · from ${me.name}${file.fileUrl ? " · file attached" : ""}`, "/dev-requests", "amber");
  revalidatePath(`/clients/${clientId}`);
  revalidatePath("/dev-requests");
}

// Dev Head / admins: assign a developer, due date, status. A developer: status of their own requests.
export async function updateChangeRequest(fd: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = s(fd, "id");
  const req = await prisma.webChangeRequest.findUnique({ where: { id }, include: { client: { select: { name: true } } } });
  if (!req) return;
  const lead = DEV_LEADS.includes(me.role);
  if (!lead && !(me.role === "WEB_DEV" && req.assignedToId === me.id)) return;

  let status = CHANGE_STATUS_KEYS.includes(s(fd, "status")) ? s(fd, "status") : req.status;
  const data: { status?: string; assignedToId?: string | null; dueDate?: string; doneAt?: string } = {};
  if (lead && fd.has("assignedToId")) {
    const dev = s(fd, "assignedToId") || null;
    data.assignedToId = dev;
    if (dev && dev !== req.assignedToId) {
      if (status === "NEW") status = "ASSIGNED";
      await notify(dev, `Website change assigned: ${req.client.name}`, `${req.title}${s(fd, "dueDate") ? ` · due ${s(fd, "dueDate")}` : ""}`, "/dev-requests", "violet");
    }
  }
  if (lead && fd.has("dueDate")) data.dueDate = s(fd, "dueDate");
  data.status = status;
  if (status === "DONE" && req.status !== "DONE") {
    data.doneAt = todayIST();
    await notify(req.requestedById, `Website change done: ${req.client.name}`, req.title, `/clients/${req.clientId}`, "emerald");
  }
  if (status !== "DONE") data.doneAt = "";
  await prisma.webChangeRequest.update({ where: { id }, data });
  revalidatePath("/dev-requests");
  revalidatePath(`/clients/${req.clientId}`);
}

export async function deleteChangeRequest(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !DEV_LEADS.includes(me.role)) return;
  const id = s(fd, "id");
  const req = await prisma.webChangeRequest.findUnique({ where: { id }, select: { clientId: true } });
  if (!req) return;
  await prisma.webChangeRequest.delete({ where: { id } });
  revalidatePath("/dev-requests");
  revalidatePath(`/clients/${req.clientId}`);
}

// ---------- waiting on client (per project) ----------

async function devUser() {
  const me = await getCurrentUser();
  return me && (DEV_ROLES.includes(me.role) || isAdmin(me.role)) ? me : null;
}

export async function addProjectWait(fd: FormData) {
  if (!(await devUser())) return;
  const id = s(fd, "projectId");
  const item = s(fd, "item") === "Other" ? s(fd, "other") : s(fd, "item");
  if (!id || !item) return;
  const p = await prisma.devProject.findUnique({ where: { id }, select: { waitingOn: true } });
  if (!p) return;
  const waits = parseWaits(p.waitingOn);
  waits.push({ id: Math.random().toString(36).slice(2, 10), item: item.slice(0, 80), since: s(fd, "since") || todayIST(), done: false, doneAt: "" });
  await prisma.devProject.update({ where: { id }, data: { waitingOn: JSON.stringify(waits) } });
  revalidatePath("/projects");
}

// mark received (or back to pending), or remove the line
export async function updateProjectWait(fd: FormData) {
  if (!(await devUser())) return;
  const id = s(fd, "projectId");
  const wid = s(fd, "waitId");
  const p = await prisma.devProject.findUnique({ where: { id }, select: { waitingOn: true } });
  if (!p) return;
  let waits = parseWaits(p.waitingOn);
  if (s(fd, "remove") === "1") waits = waits.filter((w) => w.id !== wid);
  else waits = waits.map((w) => (w.id === wid ? { ...w, done: !w.done, doneAt: w.done ? "" : todayIST() } : w));
  await prisma.devProject.update({ where: { id }, data: { waitingOn: JSON.stringify(waits) } });
  revalidatePath("/projects");
}

// ---------- client websites & AMC ----------

export async function saveClientWebsiteInfo(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !DEV_LEADS.includes(me.role)) return;
  const clientId = s(fd, "clientId");
  if (!clientId) return;
  await prisma.client.update({
    where: { id: clientId },
    data: {
      websiteName: s(fd, "websiteName"),
      websiteDomain: s(fd, "websiteDomain"),
      websitePlatform: s(fd, "websitePlatform"),
      websiteHosting: s(fd, "websiteHosting"),
      websiteExpiryDate: s(fd, "websiteExpiryDate"),
      amc: s(fd, "amc") === "on",
    },
  });
  revalidatePath("/websites");
}

export async function toggleAmcCheck(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !(DEV_ROLES.includes(me.role) || isAdmin(me.role))) return;
  const clientId = s(fd, "clientId");
  const month = s(fd, "month");
  const field = s(fd, "field");
  if (!clientId || !/^\d{4}-\d{2}$/.test(month) || !["updates", "backup", "security"].includes(field)) return;
  const cur = await prisma.amcCheck.findUnique({ where: { clientId_month: { clientId, month } } });
  const value = !(cur?.[field as "updates" | "backup" | "security"] ?? false);
  await prisma.amcCheck.upsert({
    where: { clientId_month: { clientId, month } },
    create: { clientId, month, [field]: value, by: me.name },
    update: { [field]: value, by: me.name },
  });
  revalidatePath("/websites");
}
