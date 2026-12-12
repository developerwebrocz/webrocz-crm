"use server";

import { prisma } from "@/lib/prisma";
import { attachClientSla } from "@/lib/client-sla";
import { PAYMENT_FOLLOWUP_BY } from "@/lib/domain";
import { SERVICES, SERVICE_KEYS, type ServiceKey, companyFor, stateFromGstin, GADS_TYPE_KEYS } from "@/lib/domain";
import { ownClientsOf, SERVICE_ALIAS, SHARED_AM, managedBy } from "@/lib/am-scope";
import { managesClient } from "@/lib/am-access";
import { setClientFollowupDate } from "@/lib/followup-date";
import { NAME_ONLY } from "@/lib/team-kinds";
import { nextInvoiceNumbers } from "@/lib/invoice-number";
import { todayIST } from "@/lib/india-date";
import { GO_LIVE_CHECKLIST, isLiveStatus } from "@/lib/dev-work";
import { WEB_ROCZ_CLIENT_SERVICES, detailFromCounts } from "@/lib/webrocz-services";
import { hashPassword, verifyPassword, getCurrentUser, getRealUser } from "@/lib/auth";
import { sendEmailResult, emailConfigured, inviteEmailHtml } from "@/lib/email";
import { SESSION_COOKIE, IMPERSONATE_COOKIE, signSession, signImpersonation } from "@/lib/session";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

function s(fd: FormData, k: string) {
  const v = fd.get(k);
  return typeof v === "string" ? v.trim() : "";
}
function n(fd: FormData, k: string) {
  const v = parseInt(s(fd, k), 10);
  return Number.isFinite(v) ? v : 0;
}
// Next CLI-#### client code. Scans only CLI- codes and takes the NUMERIC max, so it is not
// thrown off by other-prefix codes in the same table (e.g. SEO-###) — a lexicographic
// "order by code desc" would pick "SEO-…" over "CLI-…" and mint a colliding code.
async function nextClientCode() {
  const rows = await prisma.client.findMany({ where: { code: { startsWith: "CLI-" } }, select: { code: true } });
  const max = rows.reduce((m, c) => Math.max(m, parseInt(c.code.slice(4), 10) || 0), 999);
  return `CLI-${max + 1}`;
}
// Full-access admin: Super Admin or Sub Admin. Used for edit/delete of core records.
async function isAdmin() {
  const u = await getCurrentUser();
  return u?.role === "SUPER_ADMIN" || u?.role === "SUB_ADMIN";
}
// the logged-in user when their role is in the list, otherwise null
async function userIn(roles: string[]) {
  const u = await getCurrentUser();
  return u && roles.includes(u.role) ? u : null;
}
const CLIENT_TEAM = ["SUPER_ADMIN", "SUB_ADMIN", "AM_HEAD", "ACCOUNT_MANAGER", "DM_EXEC"];
// A client with invoices (old billing or GST invoices) is never deleted: deleting a client also deletes its invoices and payments.
async function hasInvoices(clientId: string) {
  const [a, b] = await Promise.all([prisma.invoice.count({ where: { clientId } }), prisma.salesInvoice.count({ where: { clientId } })]);
  return a + b > 0;
}
// a Sub Admin may not change, deactivate or reset the Super Admin account
async function protectsOwner(me: { role: string }, targetId: string) {
  if (me.role === "SUPER_ADMIN") return false;
  const t = await prisma.user.findUnique({ where: { id: targetId }, select: { role: true } });
  return t?.role === "SUPER_ADMIN";
}

// ---- Google Ads daily entry: replace one client+date's campaigns from the form ----
export async function saveGoogleAdsDay(fd: FormData) {
  const u = await getCurrentUser();
  if (!u) redirect("/login");

  const clientId = s(fd, "clientId");
  const date = s(fd, "date");
  const period = s(fd, "period") || "YESTERDAY";
  if (!clientId || !date) redirect(`/google-ads?period=${period}`);

  // Only the client's account manager (or a head/admin) may enter data.
  const client = await prisma.client.findUnique({ where: { id: clientId } });
  const isHead = u.role === "AM_HEAD" || u.role === "SUPER_ADMIN" || u.role === "SUB_ADMIN";
  if (!client || (!isHead && !(await managesClient(u.id, clientId)))) redirect(`/google-ads?period=${period}`);

  const rowCount = n(fd, "rows") || 8;
  const GADS_TYPES_OK = GADS_TYPE_KEYS as readonly string[];
  const data: { clientId: string; date: string; name: string; type: string; spent: number; leads: number; conversions: number; status: string; updatedBy: string }[] = [];
  for (let i = 0; i < rowCount; i++) {
    const name = s(fd, `name_${i}`);
    if (!name) continue;
    const type = GADS_TYPES_OK.includes(s(fd, `type_${i}`)) ? s(fd, `type_${i}`) : "SEARCH";
    const status = s(fd, `status_${i}`) === "PAUSED" ? "PAUSED" : "ACTIVE";
    data.push({
      clientId, date, name, type,
      spent: n(fd, `spent_${i}`), leads: n(fd, `leads_${i}`), conversions: n(fd, `conv_${i}`),
      status, updatedBy: u.name.split(" ")[0],
    });
  }

  // Replace the whole day so removed rows disappear too.
  await prisma.googleAdsCampaign.deleteMany({ where: { clientId, date } });
  if (data.length) await prisma.googleAdsCampaign.createMany({ data });

  revalidatePath("/google-ads");
  redirect(`/google-ads?period=${period}`);
}

// ---- SEO work items (blogs / backlinks / keywords / local SEO / audit) — add, edit, import ----
const SEO_TYPES = ["blog", "backlink", "ranking", "localseo", "audit"];
async function canEditSeo(clientId: string) {
  const u = await getCurrentUser();
  if (!u) return null;
  if (u.role === "SUPER_ADMIN" || u.role === "SUB_ADMIN" || u.role === "SEO_HEAD") return u;
  const a = await prisma.assignment.findFirst({ where: { clientId, userId: u.id, department: "SEO" } });
  return a ? u : null;
}
function seoBack(clientId: string) { return `/seo?client=${clientId}`; }

export async function addSeoItem(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  const category = SEO_TYPES.includes(s(fd, "category")) ? s(fd, "category") : "blog";
  const dateStr = s(fd, "date");
  const date = dateStr ? new Date(dateStr + "T10:00:00") : new Date();
  const status = s(fd, "status") === "PENDING" ? "PENDING_APPROVAL" : "COMPLETED";
  const data: Record<string, unknown> = { clientId, userId: u.id, date, workType: category, quantity: 1, status, title: s(fd, "title") || null };
  if (category === "ranking") { data.keyword = s(fd, "keyword") || null; data.prevPosition = n(fd, "prev") || null; data.currPosition = n(fd, "curr") || null; data.title = `Ranking: ${s(fd, "keyword")}`; }
  if (category === "backlink") data.proofLink = s(fd, "proofLink") || null;
  await prisma.workUpdate.create({ data: data as never });
  revalidatePath("/seo");
  redirect(seoBack(clientId));
}

export async function setSeoItemStatus(fd: FormData) {
  const id = s(fd, "id"); const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  const next = s(fd, "status") === "PENDING" ? "PENDING_APPROVAL" : "COMPLETED";
  await prisma.workUpdate.update({ where: { id }, data: { status: next } });
  revalidatePath("/seo");
  redirect(seoBack(clientId));
}

export async function deleteSeoItem(fd: FormData) {
  const id = s(fd, "id"); const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  await prisma.workUpdate.delete({ where: { id } });
  revalidatePath("/seo");
  redirect(seoBack(clientId));
}

// Bulk import from Excel — the user copies cells from Excel and pastes them (tab- or
// comma-separated), one item per line. Column meaning depends on the category.
export async function importSeoItems(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  const category = SEO_TYPES.includes(s(fd, "category")) ? s(fd, "category") : "blog";
  const raw = s(fd, "rows");
  const monthDate = s(fd, "date") ? new Date(s(fd, "date") + "T10:00:00") : new Date();
  const rows: { clientId: string; userId: string; date: Date; workType: string; quantity: number; status: string; title: string | null; keyword?: string | null; prevPosition?: number | null; currPosition?: number | null; proofLink?: string | null }[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const cells = line.split(/\t|,/).map((c) => c.trim());
    if (!cells[0]) continue;
    const base = { clientId, userId: u.id, date: monthDate, workType: category, quantity: 1, status: "COMPLETED" };
    if (category === "ranking") {
      const prev = parseInt(cells[1], 10); const curr = parseInt(cells[2], 10);
      rows.push({ ...base, title: `Ranking: ${cells[0]}`, keyword: cells[0], prevPosition: Number.isFinite(prev) ? prev : null, currPosition: Number.isFinite(curr) ? curr : null });
    } else if (category === "backlink") {
      rows.push({ ...base, title: cells[0].startsWith("http") ? `Backlink from ${cells[0].replace(/^https?:\/\//, "").split("/")[0]}` : `Backlink from ${cells[0]}`, proofLink: cells[1] || (cells[0].startsWith("http") ? cells[0] : "") });
    } else {
      rows.push({ ...base, title: cells[0] });
    }
  }
  if (rows.length) await prisma.workUpdate.createMany({ data: rows as never });
  revalidatePath("/seo");
  redirect(seoBack(clientId));
}

// ---- Blog slot tracker (8 slots × 3 stages: Blog · Image · Website) ----
const BLOG_CYCLE: Record<string, [string, string]> = { blog: ["PENDING", "PUBLISHED"], image: ["PENDING", "DONE"], web: ["PENDING", "LIVE"] };
export async function toggleBlogStage(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  const id = s(fd, "id");
  const field = s(fd, "field");
  if (!["blog", "image", "web"].includes(field)) redirect(seoBack(clientId));
  const slot = await prisma.seoBlogSlot.findUnique({ where: { id } });
  if (!slot || slot.clientId !== clientId) redirect(seoBack(clientId));
  const [off, on] = BLOG_CYCLE[field];
  const cur = (slot as unknown as Record<string, string>)[field];
  await prisma.seoBlogSlot.update({ where: { id }, data: { [field]: cur === on ? off : on } });
  revalidatePath("/seo");
  redirect(seoBack(clientId) + "&tab=blog");
}

export async function saveBlogSlot(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  const id = s(fd, "id");
  const data = {
    writer: s(fd, "writer"), title: s(fd, "title"), link: s(fd, "link"),
    blog: s(fd, "blog") === "PUBLISHED" ? "PUBLISHED" : "PENDING",
    image: s(fd, "image") === "DONE" ? "DONE" : "PENDING",
    web: s(fd, "web") === "LIVE" ? "LIVE" : "PENDING",
  };
  if (id) {
    await prisma.seoBlogSlot.update({ where: { id }, data });
  } else {
    const month = s(fd, "month");
    const last = await prisma.seoBlogSlot.findFirst({ where: { clientId, month }, orderBy: { slot: "desc" } });
    await prisma.seoBlogSlot.create({ data: { clientId, month, slot: (last?.slot ?? 0) + 1, ...data } });
  }
  revalidatePath("/seo");
  redirect(seoBack(clientId) + "&tab=blog");
}

export async function addBlogSlot(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  const month = s(fd, "month");
  const writer = s(fd, "writer");
  const last = await prisma.seoBlogSlot.findFirst({ where: { clientId, month }, orderBy: { slot: "desc" } });
  await prisma.seoBlogSlot.create({ data: { clientId, month, slot: (last?.slot ?? 0) + 1, writer } });
  revalidatePath("/seo");
  redirect(seoBack(clientId) + "&tab=blog");
}

export async function deleteBlogSlot(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  await prisma.seoBlogSlot.delete({ where: { id: s(fd, "id") } });
  revalidatePath("/seo");
  redirect(seoBack(clientId) + "&tab=blog");
}

// ---- Per-client SEO master fields (targets / priority / schedule / GSC-GA) — head/admin ----
export async function saveClientSeoMeta(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await getCurrentUser();
  if (!u || (u.role !== "SUPER_ADMIN" && u.role !== "SUB_ADMIN" && u.role !== "SEO_HEAD")) redirect(seoBack(clientId));
  await prisma.client.update({
    where: { id: clientId },
    data: {
      seoPriority: s(fd, "priority"), seoScheduleDays: s(fd, "schedule"),
      blogTarget: n(fd, "blogTarget"), backlinkTarget: n(fd, "backlinkTarget"), keywordTarget: n(fd, "keywordTarget"),
      gscLink: s(fd, "gscLink"), gaLink: s(fd, "gaLink"),
    },
  });
  revalidatePath("/seo");
  redirect(seoBack(clientId));
}

// ---- Local SEO / GMB rows ----
async function canEditGmb() {
  const u = await getCurrentUser();
  if (!u) return null;
  return ["SUPER_ADMIN", "SUB_ADMIN", "SEO_HEAD", "SEO"].includes(u.role) ? u : null;
}
export async function saveGmb(fd: FormData) {
  const u = await canEditGmb();
  if (!u) redirect("/seo?view=gmb");
  const id = s(fd, "id");
  const data = {
    name: s(fd, "name"), assigned: s(fd, "assigned"), gmbLink: s(fd, "gmbLink"),
    monthlyPosts: n(fd, "monthlyPosts"), postsDone: n(fd, "postsDone"), lastPostDate: s(fd, "lastPostDate"),
    citations: n(fd, "citations"), reviews: n(fd, "reviews"), reviewsNote: s(fd, "reviewsNote"),
    localo: s(fd, "localo") === "on" || s(fd, "localo") === "true",
  };
  if (id) await prisma.gmbClient.update({ where: { id }, data });
  else await prisma.gmbClient.create({ data });
  revalidatePath("/seo");
  redirect("/seo?view=gmb");
}
export async function deleteGmb(fd: FormData) {
  const u = await canEditGmb();
  if (!u) redirect("/seo?view=gmb");
  await prisma.gmbClient.delete({ where: { id: s(fd, "id") } });
  revalidatePath("/seo");
  redirect("/seo?view=gmb");
}

// ---- Monthly report delivery ----
export async function saveSeoReport(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo?view=reports");
  const month = s(fd, "month");
  const data = {
    reportDate: s(fd, "reportDate"), status: s(fd, "status") === "SENT" ? "SENT" : "PENDING",
    gscDone: s(fd, "gscDone") === "on" || s(fd, "gscDone") === "true",
    gaDone: s(fd, "gaDone") === "on" || s(fd, "gaDone") === "true",
    assigned: s(fd, "assigned"), keywordStatus: s(fd, "keywordStatus"), note: s(fd, "note"),
  };
  await prisma.seoReport.upsert({
    where: { clientId_month: { clientId, month } },
    update: data,
    create: { clientId, month, ...data },
  });
  revalidatePath("/seo");
  redirect(s(fd, "back") || "/seo?view=reports");
}

// ---- SEO employee adds a new client to their board ----
export async function createSeoClient(fd: FormData) {
  const u = await getCurrentUser();
  if (!u || !["SEO", "SEO_HEAD", "SUPER_ADMIN", "SUB_ADMIN"].includes(u.role)) redirect("/seo");
  const name = s(fd, "name");
  if (!name) redirect("/seo");
  // next SEO-xxx code
  const existing = await prisma.client.findMany({ where: { code: { startsWith: "SEO-" } }, select: { code: true } });
  const maxN = existing.reduce((m, c) => Math.max(m, parseInt(c.code.replace("SEO-", "")) || 0), 0);
  const code = `SEO-${String(maxN + 1).padStart(3, "0")}`;
  const amId = s(fd, "accountManagerId");
  const client = await prisma.client.create({
    data: {
      code, name, website: s(fd, "website"), industry: s(fd, "industry") || "SEO",
      status: "ACTIVE", monthlyRetainer: n(fd, "budget"),
      seoPriority: s(fd, "priority"), seoScheduleDays: s(fd, "schedule"),
      blogTarget: n(fd, "blogTarget") || 8, backlinkTarget: n(fd, "backlinkTarget"), keywordTarget: n(fd, "keywordTarget") || 10,
      pocName: s(fd, "poc") || null,
      ...(amId ? { accountManager: { connect: { id: amId } } } : {}),
    },
  });
  await prisma.clientService.create({ data: { clientId: client.id, service: "SEO" } });
  // assign to the current SEO user so it shows on their board (heads see all anyway)
  if (u.role === "SEO" || u.role === "SEO_HEAD") await prisma.assignment.create({ data: { clientId: client.id, userId: u.id, department: "SEO" } });
  revalidatePath("/seo");
  redirect(`/seo?client=${client.id}`);
}

// ---- SEO employee edits / deletes a client on their board ----
export async function updateSeoClient(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/seo");
  const name = s(fd, "name");
  const amId = s(fd, "accountManagerId");
  await prisma.client.update({
    where: { id: clientId },
    data: {
      ...(name ? { name } : {}),
      website: s(fd, "website"), industry: s(fd, "industry") || "SEO",
      monthlyRetainer: n(fd, "budget"), seoPriority: s(fd, "priority"), seoScheduleDays: s(fd, "schedule"),
      blogTarget: n(fd, "blogTarget") || 8, backlinkTarget: n(fd, "backlinkTarget"), keywordTarget: n(fd, "keywordTarget") || 10,
      pocName: s(fd, "poc") || null,
      ...(amId ? { accountManager: { connect: { id: amId } } } : { accountManager: { disconnect: true } }),
    },
  });
  revalidatePath("/seo");
  redirect(`/seo?client=${clientId}`);
}

export async function deleteSeoClient(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect(`/seo?client=${clientId}`);
  if (await hasInvoices(clientId)) redirect(`/seo?client=${clientId}&nodelete=1`);
  await prisma.client.delete({ where: { id: clientId } });
  revalidatePath("/seo");
  redirect("/seo");
}

// ---- Full SEO client board (one card = blogs + keywords + backlinks + GSC + GA), matches the uploaded design ----
const BLOG_STATUS_MAP: Record<string, { blog: string; image: string; web: string }> = {
  "Published": { blog: "PUBLISHED", image: "DONE", web: "LIVE" },
  "Pending Review": { blog: "REVIEW", image: "DONE", web: "PENDING" },
  "Draft": { blog: "PENDING", image: "PENDING", web: "PENDING" },
};
function f(fd: FormData, k: string) { const v = parseFloat(s(fd, k)); return Number.isFinite(v) ? v : 0; }

export async function saveSeoClientBoard(fd: FormData) {
  const clientId = s(fd, "clientId");
  const u = await canEditSeo(clientId);
  if (!u) redirect("/");
  const month = s(fd, "month");

  // --- Blogs ---
  const blogCount = Math.min(30, n(fd, "blogCount"));
  const blogRows = [];
  for (let i = 0; i < blogCount; i++) {
    const statusLabel = s(fd, `blog_${i}_status`) || "Draft";
    const st = BLOG_STATUS_MAP[statusLabel] ?? BLOG_STATUS_MAP["Draft"];
    blogRows.push({ clientId, month, slot: i + 1, title: s(fd, `blog_${i}_title`), link: s(fd, `blog_${i}_link`), blogDate: s(fd, `blog_${i}_date`), blog: st.blog, image: st.image, web: st.web });
  }
  await prisma.seoBlogSlot.deleteMany({ where: { clientId, month } });
  if (blogRows.length) await prisma.seoBlogSlot.createMany({ data: blogRows });

  // --- Keywords ---
  const kwCount = Math.min(50, n(fd, "kwCount"));
  const kwRows = [];
  for (let i = 0; i < kwCount; i++) kwRows.push({ clientId, month, slot: i + 1, keyword: s(fd, `kw_${i}_keyword`), lastPos: n(fd, `kw_${i}_last`), currPos: n(fd, `kw_${i}_curr`) });
  await prisma.seoKeyword.deleteMany({ where: { clientId, month } });
  if (kwRows.length) await prisma.seoKeyword.createMany({ data: kwRows });

  // --- Backlinks ---
  const blCount = Math.min(50, n(fd, "blCount"));
  const blRows = [];
  for (let i = 0; i < blCount; i++) blRows.push({ clientId, month, slot: i + 1, type: s(fd, `bl_${i}_type`) || "Guest Post", status: s(fd, `bl_${i}_status`) || "Live", link: s(fd, `bl_${i}_link`), da: n(fd, `bl_${i}_da`), date: s(fd, `bl_${i}_date`) });
  await prisma.seoBacklink.deleteMany({ where: { clientId, month } });
  if (blRows.length) await prisma.seoBacklink.createMany({ data: blRows });

  // --- GSC + GA analytics ---
  const impressions = n(fd, "gsc_impressions"), clicks = n(fd, "gsc_clicks");
  const ctr = impressions ? +((clicks / impressions) * 100).toFixed(2) : 0;
  const ana = {
    gscImpressions: impressions, gscClicks: clicks, gscCtr: ctr, gscPosition: f(fd, "gsc_position"),
    gaUsers: n(fd, "ga_active"), gaNewUsers: n(fd, "ga_new"), gaOrganic: n(fd, "ga_organic"), gaOrganicSocial: n(fd, "ga_organicsocial"),
    gaSessions: n(fd, "ga_sessions"), gaBounce: f(fd, "ga_bounce"), gaEngagement: s(fd, "ga_engagement"),
  };
  await prisma.seoAnalytics.upsert({ where: { clientId_month: { clientId, month } }, update: ana, create: { clientId, month, ...ana } });
  // DA + notes are per-client values
  await prisma.client.update({ where: { id: clientId }, data: { domainAuthority: n(fd, "da"), notes: s(fd, "notes") } });

  revalidatePath("/seo");
  redirect(`/seo?client=${clientId}`);
}

// ---- Creative task board (Designer / Video Editor) ----
async function creativeGuard(taskId: string) {
  const u = await getCurrentUser();
  if (!u) return null;
  const t = await prisma.creativeTask.findUnique({ where: { id: taskId } });
  if (!t) return null;
  const ok = u.role === "SUPER_ADMIN" || u.role === "SUB_ADMIN" || t.assignedToId === u.id;
  return ok ? t : null;
}
function creativePath(kind: string) {
  return kind === "VIDEO" ? "/videos" : "/designs";
}

export async function saveCreativeTask(fd: FormData) {
  const id = s(fd, "id");
  const t = await creativeGuard(id);
  if (!t) redirect("/");
  const CS = ["PENDING", "IN_PROGRESS", "REVIEW", "COMPLETED"];
  const PR = ["HIGH", "MEDIUM", "LOW"];
  await prisma.creativeTask.update({
    where: { id },
    data: {
      status: CS.includes(s(fd, "status")) ? s(fd, "status") : t.status,
      priority: PR.includes(s(fd, "priority")) ? s(fd, "priority") : t.priority,
      dueDate: s(fd, "dueDate") || t.dueDate,
      dimensions: s(fd, "dimensions"),
      brief: s(fd, "brief"),
      notes: s(fd, "notes"),
      refLink: s(fd, "refLink"),
      rawLink: s(fd, "rawLink"),
      finalLink: s(fd, "finalLink"),
    },
  });
  revalidatePath(creativePath(t.kind));
  redirect(creativePath(t.kind));
}

export async function setCreativeStatus(fd: FormData) {
  const id = s(fd, "id");
  const t = await creativeGuard(id);
  if (!t) redirect("/");
  const next = s(fd, "status");
  const CS = ["PENDING", "IN_PROGRESS", "REVIEW", "COMPLETED"];
  if (CS.includes(next)) await prisma.creativeTask.update({ where: { id }, data: { status: next } });
  revalidatePath(creativePath(t.kind));
  redirect(creativePath(t.kind));
}

export async function addCreativeTask(fd: FormData) {
  const u = await getCurrentUser();
  if (!u) redirect("/login");
  const kind = s(fd, "kind") === "VIDEO" ? "VIDEO" : "DESIGN";
  const prefix = kind === "VIDEO" ? "VID" : "DSG";
  const count = await prisma.creativeTask.count({ where: { assignedToId: u.id, kind } });
  const title = s(fd, "title") || (kind === "VIDEO" ? "Additional Video" : "Additional Design");
  // "New Client - Add Name": when the designer picks the new-client option and types a name,
  // create a minimal client on the fly and attach the task to it.
  const newClientName = s(fd, "newClient").trim();
  let clientId = s(fd, "clientId") || null;
  // Video team: a pick like "name:Digital Hat" (the agency's own brands, and names the team
  // added) is kept as a name on the video — not a client record.
  let clientLabel = "";
  if (clientId?.startsWith(NAME_ONLY)) {
    if (!newClientName) clientLabel = clientId.slice(NAME_ONLY.length).replace(/\s+/g, " ").trim().slice(0, 160);
    clientId = null;
  }
  if (newClientName) {
    // a name the designer / video team adds ("＋ Add new client") goes on their own list — not
    // a client record; if it is a client already, that client is used
    const typed = newClientName.replace(/\s+/g, " ").slice(0, 160);
    const same = (await prisma.client.findMany({ select: { id: true, name: true } })).filter((c) => c.name.trim().toLowerCase() === typed.toLowerCase());
    clientId = same.length === 1 ? same[0].id : null;
    clientLabel = same.length === 1 ? "" : typed;
  }
  await prisma.creativeTask.create({
    data: {
      kind, code: `${prefix}-${String(count + 1).padStart(3, "0")}`, title,
      clientId, clientLabel, assignedToId: u.id, assignedById: u.id,
      // "Other" picked: the type they typed in
      type: (s(fd, "type") === "Other" && s(fd, "otherType").replace(/\s+/g, " ").trim().slice(0, 40)) || s(fd, "type") || (kind === "VIDEO" ? "Reel" : "Social Creative"),
      priority: ["HIGH", "MEDIUM", "LOW"].includes(s(fd, "priority")) ? s(fd, "priority") : "MEDIUM",
      status: "PENDING", source: "ADDITIONAL",
      assignedDate: s(fd, "assignedDate"), dueDate: s(fd, "dueDate"),
      dimensions: s(fd, "dimensions"), brief: s(fd, "brief"), refLink: s(fd, "refLink"), rawLink: s(fd, "rawLink"),
    },
  });
  revalidatePath(creativePath(kind));
  redirect(creativePath(kind));
}

export async function deleteCreativeTask(fd: FormData) {
  const id = s(fd, "id");
  const t = await creativeGuard(id); // owner or Super Admin only
  if (!t) redirect("/");
  await prisma.creativeTask.delete({ where: { id } });
  revalidatePath(creativePath(t.kind));
  revalidatePath("/");
  revalidatePath("/reports/creative");
  // If called from the report, stay there; otherwise the board.
  const from = s(fd, "from");
  redirect(from === "report" ? "/reports/creative" : creativePath(t.kind));
}

// ---- In-app notifications ----
// Roles that can prepare content and hand a creative task to a designer / editor.
const CREATIVE_ASSIGNER = ["SUPER_ADMIN", "SUB_ADMIN", "AM_HEAD", "ACCOUNT_MANAGER", "DM_EXEC"];

async function notify(userId: string, title: string, body: string, link: string, tone = "violet") {
  if (!userId) return;
  try { await prisma.notification.create({ data: { userId, title, body, link, tone } }); } catch { /* notifications are best-effort */ }
}

export async function markNotificationsRead() {
  const me = await getCurrentUser();
  if (!me) return;
  await prisma.notification.updateMany({ where: { userId: me.id, read: false }, data: { read: true } });
  await prisma.task.updateMany({ where: { assignedToId: me.id, seen: false }, data: { seen: true } });
  // the live alerts showing right now (reminders, overdue projects, renewals…) stop counting until something new comes up
  const { getAlerts } = await import("@/lib/queries");
  const { keys } = await getAlerts(me.id, me.role);
  await prisma.user.update({ where: { id: me.id }, data: { alertsSeen: JSON.stringify(keys) } });
  revalidatePath("/", "layout");
}

// Account Manager (or a head / admin) prepares content and assigns a design/video task to a
// specific team member. It lands on THAT person's Studio board and pings them a notification.
export async function assignCreativeTask(fd: FormData) {
  const me = await getCurrentUser();
  // the video team lead (a Video Editor marked as lead) assigns video work to their own team
  const videoLead = !!me && me.role === "EDITOR" && me.teamLead;
  // … and the design team lead (a Designer marked as lead) assigns design work to the designers
  const designLead = !!me && me.role === "DESIGNER" && me.teamLead;
  if (!me || !(CREATIVE_ASSIGNER.includes(me.role) || videoLead || designLead)) redirect("/");
  const assignedToId = s(fd, "assignedToId");
  const title = s(fd, "title");
  if (!assignedToId || !title) redirect("/");
  const assignee = await prisma.user.findUnique({ where: { id: assignedToId } });
  if (!assignee || (assignee.role !== "DESIGNER" && assignee.role !== "EDITOR")) redirect("/");
  if (videoLead && assignee.role !== "EDITOR") redirect("/");
  if (designLead && assignee.role !== "DESIGNER") redirect("/");
  const kind = assignee.role === "EDITOR" ? "VIDEO" : "DESIGN";
  const prefix = kind === "VIDEO" ? "VID" : "DSG";
  const count = await prisma.creativeTask.count({ where: { assignedToId, kind } });
  // Video work can be for one of the agency's own brands / a name the video team added
  // ("name:Digital Hat"): kept as a name on the video — there is no client record for it.
  const picked = s(fd, "clientId");
  const clientLabel = picked.startsWith(NAME_ONLY) && kind === "VIDEO" ? picked.slice(NAME_ONLY.length).replace(/\s+/g, " ").trim().slice(0, 160) : "";
  const clientId = picked.startsWith(NAME_ONLY) ? null : picked || null;
  const client = clientId ? await prisma.client.findUnique({ where: { id: clientId }, select: { name: true } }) : clientLabel ? { name: clientLabel } : null;
  const path = kind === "VIDEO" ? "/videos" : "/designs";
  await prisma.creativeTask.create({
    data: {
      kind, code: `${prefix}-${String(count + 1).padStart(3, "0")}`, title,
      clientId, clientLabel, assignedToId, assignedById: me.id,
      type: s(fd, "type") || (kind === "VIDEO" ? "Reel" : "Social Creative"),
      priority: ["HIGH", "MEDIUM", "LOW"].includes(s(fd, "priority")) ? s(fd, "priority") : "MEDIUM",
      status: "PENDING", source: "ADDITIONAL",
      assignedDate: s(fd, "assignedDate") || new Date().toISOString().slice(0, 10),
      dueDate: s(fd, "dueDate"),
      dimensions: s(fd, "dimensions"), brief: s(fd, "brief"), refLink: s(fd, "refLink"), rawLink: s(fd, "rawLink"),
    },
  });
  await notify(assignedToId,
    `New ${kind === "VIDEO" ? "video" : "design"} assigned: ${title}`,
    `From ${me.name}${client ? ` · ${client.name}` : ""}`, path, "violet");
  revalidatePath(path);
  revalidatePath("/");
  redirect(s(fd, "from") || "/");
}

// Parse the services / deliverables / assignments block shared by create + edit.
function parseServiceBlock(fd: FormData, clientId: string) {
  const services = SERVICE_KEYS.filter((k) => fd.get(`svc_${k}`) === "on");

  const deliverables: { clientId: string; service: string; metric: string; agreed: number }[] = [];
  for (const svc of services) {
    for (const m of SERVICES[svc as ServiceKey].metrics) {
      const val = n(fd, `del_${svc}_${m.key}`);
      if (val > 0) deliverables.push({ clientId, service: svc, metric: m.key, agreed: val });
    }
  }

  const raw: { clientId: string; userId: string; department: string }[] = [];
  const push = (uid: string, dept: string) => { if (uid) raw.push({ clientId, userId: uid, department: dept }); };
  push(s(fd, "accountManagerId"), "ACCOUNT");
  // "Also works on this client" — shared with other account managers
  for (const uid of fd.getAll("sharedAmIds")) if (String(uid) !== s(fd, "accountManagerId")) push(String(uid), SHARED_AM);
  push(s(fd, "amHeadId"), "ACCOUNT");
  push(s(fd, "seoHeadId"), "SEO");
  push(s(fd, "seoMemberId"), "SEO");
  push(s(fd, "designerId"), "DESIGN");
  push(s(fd, "editorId"), "VIDEO");
  push(s(fd, "devId"), "DEV");
  const seen = new Set<string>();
  const assignments = raw.filter((a) => {
    const key = `${a.userId}:${a.department}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { services, deliverables, assignments };
}

// Text descriptors captured per service (website type, branding scope, "other" specify).
function serviceDetail(fd: FormData, svc: string) {
  if (svc === "WEBSITE_DEV") return s(fd, "del_WEBSITE_DEV_websiteType") || null;
  if (svc === "BRANDING") return s(fd, "del_BRANDING_brandingScope") || null;
  if (svc === "OTHER") return s(fd, "detail_OTHER") || null;
  return null;
}

function clientScalars(fd: FormData) {
  return {
    name: s(fd, "name"),
    website: s(fd, "website") || null,
    industry: s(fd, "industry") || null,
    monthlyRetainer: n(fd, "monthlyRetainer"),
    pocName: s(fd, "pocName") || null,
    pocMobile: s(fd, "pocMobile") || null,
    pocEmail: s(fd, "pocEmail") || null,
    status: s(fd, "status") || "ACTIVE",
    onboardDate: s(fd, "onboardDate") ? new Date(s(fd, "onboardDate")) : new Date(),
    accountManagerId: s(fd, "accountManagerId") || null,
    notes: s(fd, "notes") || null,
  };
}

export async function createClient(fd: FormData) {
  if (!(await userIn(CLIENT_TEAM))) redirect("/");
  const scalars = clientScalars(fd);
  if (!scalars.name) throw new Error("Client name is required");

  const code = await nextClientCode();

  const client = await prisma.client.create({ data: { code, ...scalars } });
  const { services, deliverables, assignments } = parseServiceBlock(fd, client.id);

  await prisma.clientService.createMany({ data: services.map((svc) => ({ clientId: client.id, service: svc, detail: serviceDetail(fd, svc) })) });
  if (deliverables.length) await prisma.deliverable.createMany({ data: deliverables });
  if (assignments.length) {
    await prisma.assignment.createMany({ data: assignments });
    // Ping every tagged team member that they're on a new client.
    const deptLabel: Record<string, string> = { ACCOUNT: "Account Manager", SEO: "SEO", DESIGN: "Design", VIDEO: "Video", DEV: "Developer" };
    const byUser = new Map<string, string[]>();
    for (const a of assignments) byUser.set(a.userId, [...(byUser.get(a.userId) ?? []), deptLabel[a.department] ?? a.department]);
    await Promise.all([...byUser].map(([uid, depts]) =>
      notify(uid, `New client: ${client.name}`, `You've been assigned — ${depts.join(" · ")}`, `/clients/${client.id}`, "emerald")));
  }

  revalidatePath("/");
  revalidatePath("/clients");
  redirect(`/clients/${client.id}`);
}

// Accountant (or admin) adds a client directly from the finance dashboard.
// Lightweight: captures billing-relevant fields only, then returns to the dashboard.
// Save an uploaded file (e.g. a signed SLA) under /public/uploads/<subdir>; returns its URL.
async function saveClientUpload(file: unknown, subdir: string): Promise<string> {
  if (!file || typeof file === "string") return "";
  const f = file as File;
  if (!f.size || !f.arrayBuffer) return "";
  const { writeFile, mkdir } = await import("node:fs/promises");
  const path = await import("node:path");
  const buf = Buffer.from(await f.arrayBuffer());
  const safe = (f.name || "file").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-60);
  const fname = `${Date.now()}-${safe}`;
  const dir = path.join(process.cwd(), "public", "uploads", subdir);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, fname), buf);
  return `/uploads/${subdir}/${fname}`;
}

export async function addClientFromFinance(fd: FormData) {
  const u = await getCurrentUser();
  if (!u || !["ACCOUNTANT", "SUPER_ADMIN"].includes(u.role)) redirect("/");
  const scalars = clientScalars(fd);
  if (!scalars.name) redirect("/?client=missingname");

  const code = await nextClientCode();

  const gst = Math.max(0, n(fd, "gst")); // 0 = no GST, else rate %
  const gstin = s(fd, "gstin");
  // Web Rocz / Web Rocz Pvt Ltd forms send their company, so the client shows in that company's
  // list even when no amount (and so no invoice) was entered. Other forms do not send it.
  const billingCompany = ["WEB_ROCZ", "WEB_ROCZ_PVT"].includes(s(fd, "billingCompany")) ? s(fd, "billingCompany") : "";
  const client = await prisma.client.create({ data: { code, ...scalars, gstApplicable: gst > 0, gstRate: gst > 0 ? gst : 18, gstin, ...(billingCompany ? { billingCompany } : {}), ...(fd.has("billingDay") ? { billingDay: Math.min(31, Math.max(0, n(fd, "billingDay"))) } : {}), ...(fd.has("paymentTerm") ? { paymentTerm: ["PREPAID", "POSTPAID"].includes(s(fd, "paymentTerm")) ? s(fd, "paymentTerm") : "" } : {}) } });

  // A client who takes both services gets a SEPARATE invoice per service, so the
  // Website-vs-DM split stays exact (no lumped "Both" invoice). Amounts are entered
  // per service (before GST); "amount paid" is distributed across them, Website first.
  const dmAmt = Math.max(0, n(fd, "dmAmount"));
  // Specific Digital Marketing services picked in the Add-Client form (SEO / Meta Ads / …).
  const dmServices = fd.getAll("dmServices").map((v) => String(v).trim()).filter(Boolean);
  // Website services come from the itemized "Services & amounts" block (websiteItems JSON):
  // Domain / Hosting + SSL / Website Designing / any custom service, each with its own amount.
  let webItems: { name: string; amount: number }[] = [];
  try {
    const parsed = JSON.parse(s(fd, "websiteItems") || "[]");
    if (Array.isArray(parsed)) webItems = parsed.map((it) => ({ name: String(it?.name ?? "").trim(), amount: Math.max(0, Math.round(Number(it?.amount) || 0)) })).filter((it) => it.name);
  } catch { /* ignore malformed */ }
  // Legacy fallback for the older plain-amount add-client form.
  if (webItems.length === 0) {
    const webAmt = Math.max(0, n(fd, "webAmount"));
    const domainAmt = Math.max(0, n(fd, "domainAmount"));
    const hostingAmt = Math.max(0, n(fd, "hostingAmount"));
    if (webAmt > 0) webItems.push({ name: "Website Designing", amount: webAmt });
    if (domainAmt > 0) webItems.push({ name: "Domain", amount: domainAmt });
    if (hostingAmt > 0) webItems.push({ name: "Hosting + SSL", amount: hostingAmt });
  }
  // Mirror what was entered in Add-client onto the client's website fields, so the Edit
  // modal shows the same services, amounts, domain name and renewal (not just the invoices).
  const domainItem = webItems.find((it) => it.name === "Domain");
  const hostingItem = webItems.find((it) => it.name === "Hosting + SSL");
  const designItem = webItems.find((it) => it.name === "Website Designing");
  // When domain/hosting is taken, auto-set register date = today and expiry = +1 year,
  // so they show pre-filled in Edit info and the Registration & Renewal card.
  const regDate = new Date().toISOString().slice(0, 10);
  const expDate = (() => { const d = new Date(regDate + "T00:00:00Z"); d.setUTCFullYear(d.getUTCFullYear() + 1); return d.toISOString().slice(0, 10); })();
  const hasRenewable = !!domainItem || !!hostingItem;
  if (webItems.length || scalars.website) {
    await prisma.client.update({
      where: { id: client.id },
      data: {
        websiteDomain: scalars.website || "",
        websiteServices: JSON.stringify(webItems.map((it) => it.name)),
        domainTaken: !!domainItem,
        hostingTaken: !!hostingItem,
        domainAmount: domainItem?.amount || 0,
        hostingAmount: hostingItem?.amount || 0,
        designAmount: designItem?.amount || 0,
        websiteRenewAmount: (domainItem?.amount || 0) + (hostingItem?.amount || 0),
        ...(hasRenewable ? { websiteTakenDate: regDate, websiteExpiryDate: expDate } : {}),
      },
    });
  }
  // ONE combined WEBSITE invoice (all ticked website services as line items) + ONE DM invoice
  // if any — so a client with Domain + Hosting + Designing gets a single invoice, not three.
  // Every ticked service is listed on the invoice, even one left without its own amount
  // (e.g. a package price entered against Domain with Hosting + Designing ticked beside it).
  const webBillable = webItems.some((it) => it.amount > 0) ? webItems : [];
  const groups: { category: string; items: { name: string; amount: number }[] }[] = [];
  if (webBillable.length) groups.push({ category: "WEBSITE", items: webBillable });
  if (dmAmt > 0) groups.push({ category: "DM", items: [{ name: "Digital Marketing", amount: dmAmt }] });

  // Tag the client's services (drives Website vs DM + shown on hover in the clients list).
  // Ticked website services + specific DM services are saved even when no amount is entered yet.
  const svcTags = [...new Set([
    ...webItems.map((it) => it.name),
    ...dmServices,
    ...(dmAmt > 0 && dmServices.length === 0 ? ["Digital Marketing"] : []),
  ])];
  if (svcTags.length) await prisma.clientService.createMany({ data: svcTags.map((s) => ({ clientId: client.id, service: s })) });

  // Web Rocz / Web Rocz Pvt Ltd add-client forms only: the counts entered beside a ticked
  // service (SEO blogs + keywords, SMO posts + AI reels, Videoshoot hours + reel edits) are
  // saved as readable text on that service. Other add-client forms never send these fields,
  // so this is a no-op for them.
  for (const sv of WEB_ROCZ_CLIENT_SERVICES) {
    if (!sv.counts || !dmServices.includes(sv.name)) continue;
    const detail = detailFromCounts(sv.counts, (f) => Math.max(0, n(fd, f)));
    if (detail) await prisma.clientService.updateMany({ where: { clientId: client.id, service: sv.name }, data: { detail } });
  }
  // SEO counts also become the client's SEO targets.
  const seoBlogs = Math.max(0, n(fd, "seoBlogs"));
  const seoKeywords = Math.max(0, n(fd, "seoKeywords"));
  if (dmServices.includes("SEO") && (seoBlogs > 0 || seoKeywords > 0)) {
    await prisma.client.update({ where: { id: client.id }, data: { ...(seoBlogs > 0 ? { blogTarget: seoBlogs } : {}), ...(seoKeywords > 0 ? { keywordTarget: seoKeywords } : {}) } });
  }

  if (groups.length) {
    let paidLeft = Math.max(0, n(fd, "paid"));
    const issueDate = todayIST();
    const dd = new Date(issueDate + "T00:00:00Z"); dd.setUTCDate(dd.getUTCDate() + 15);
    const dueDate = dd.toISOString().slice(0, 10);
    const hasGst = gst > 0;
    const clientState = stateFromGstin(gstin);
    // Same number series as the company's own invoice form (Pvt Ltd: "2026-27/164"; non-GST: "NG/2026-27/025").
    const numbers = await nextInvoiceNumbers(hasGst, issueDate, groups.length);
    let numIdx = 0;
    for (const g of groups) {
      const base = g.items.reduce((s, it) => s + it.amount, 0);
      const taxAmount = Math.round((base * gst) / 100);
      const total = base + taxAmount;
      const received = Math.min(paidLeft, total); paidLeft -= received;
      const company = companyFor(hasGst, g.category);
      const inv = await prisma.salesInvoice.create({
        data: {
          number: numbers[numIdx++], clientId: client.id, pipeline: "WEBROCZ", company,
          billTo: client.name, contact: scalars.pocName ?? "", phone: scalars.pocMobile ?? "", email: scalars.pocEmail ?? "", clientGstin: gstin,
          clientState, placeOfSupply: clientState,
          items: JSON.stringify(g.items.map((it) => ({ name: it.name, qty: 1, rate: it.amount, amount: it.amount }))),
          subtotal: base, taxPct: gst, taxAmount, total,
          received,
          paymentStatus: received >= total ? "Fully Received" : received > 0 ? "Partially Received" : "Pending",
          issueDate, dueDate,
        },
      });
      if (received > 0) await prisma.payment.create({ data: { invoiceId: inv.id, amount: received, date: issueDate, mode: "OTHER", note: "Opening balance", by: u.name } });
    }
  }

  // Optional signed SLA document uploaded with the client → shows in the company hub.
  const slaFileUrl = await saveClientUpload(fd.get("slaFile"), "slas");
  if (slaFileUrl) {
    await prisma.sla.create({
      data: {
        clientName: client.name, clientId: client.id,
        title: s(fd, "slaTitle") || "Service agreement",
        service: dmAmt > 0 && webItems.length === 0 ? "DM" : "WEBSITE",
        amount: groups.reduce((t, g) => t + g.items.reduce((s, it) => s + it.amount, 0), 0),
        gst: gst > 0,
        pocName: scalars.pocName ?? "", pocMobile: scalars.pocMobile ?? "", pocEmail: scalars.pocEmail ?? "", gstin,
        fileUrl: slaFileUrl, uploadedBy: u.name, status: groups.length ? "INVOICED" : "UPLOADED",
      },
    });
  }

  revalidatePath("/");
  revalidatePath("/clients");
  revalidatePath("/accounts");
  revalidatePath("/sla");
  const ret = s(fd, "return");
  redirect(ret ? `${ret}${ret.includes("?") ? "&" : "?"}client=added` : "/?client=added");
}

// Accountant edits a client's core info from the finance area (only the billing-relevant
// fields — leaves onboardDate / team assignments / services untouched).
export async function updateClientFinance(fd: FormData) {
  const u = await getCurrentUser();
  if (!u || !["ACCOUNTANT", "SUPER_ADMIN"].includes(u.role)) redirect("/");
  const id = s(fd, "id");
  if (!id) redirect("/accounts");
  const name = s(fd, "name");
  if (!name) redirect(`/accounts/${id}?err=name`);
  const STATUS_OK = ["ACTIVE", "ON_HOLD", "UPCOMING"];
  // Services list (Domain / Hosting + SSL / Website Designing / custom). Domain & Hosting drive
  // their amounts + the renewal; the full list is stored so it shows in Website Renewals.
  const svc = fd.getAll("svc").map((v) => String(v).trim()).filter(Boolean);
  const domainTaken = svc.includes("Domain");
  const hostingTaken = svc.includes("Hosting + SSL");
  const designTaken = svc.includes("Website Designing");
  const domainAmount = domainTaken ? Math.max(0, n(fd, "domainAmount")) : 0;
  const hostingAmount = hostingTaken ? Math.max(0, n(fd, "hostingAmount")) : 0;
  const designAmount = designTaken ? Math.max(0, n(fd, "designAmount")) : 0;
  const takenDate = s(fd, "websiteTakenDate");
  // Expiry = register date + 1 year — worked out only when the register date is actually
  // changed (or there is no expiry yet). Saving any other detail keeps the expiry as it is,
  // so one set by a renewal invoice or on the Renewals page is not reset or wiped.
  const plusYear = (() => { if (!takenDate) return ""; const d = new Date(takenDate + "T00:00:00Z"); if (isNaN(d.getTime())) return ""; d.setUTCFullYear(d.getUTCFullYear() + 1); return d.toISOString().slice(0, 10); })();
  const before = await prisma.client.findUnique({ where: { id }, select: { websiteTakenDate: true, websiteExpiryDate: true } });
  const expiryDate = takenDate && takenDate !== (before?.websiteTakenDate ?? "") ? plusYear : (before?.websiteExpiryDate || plusYear);
  await prisma.client.update({
    where: { id },
    data: {
      name,
      pocName: s(fd, "pocName") || null,
      pocMobile: s(fd, "pocMobile") || null,
      pocEmail: s(fd, "pocEmail") || null,
      status: STATUS_OK.includes(s(fd, "status")) ? s(fd, "status") : "ACTIVE",
      // Industry, monthly retainer, account manager, GST/GSTIN, website URL and the general
      // renewal date are not edited here — left untouched so they keep what was set elsewhere.
      ...(fd.has("paymentFollowupBy") ? { paymentFollowupBy: (PAYMENT_FOLLOWUP_BY as readonly string[]).includes(s(fd, "paymentFollowupBy")) ? s(fd, "paymentFollowupBy") : "" } : {}),
      websiteDomain: s(fd, "websiteDomain"),
      websiteServices: JSON.stringify(svc),
      domainTaken, domainAmount,
      hostingTaken, hostingAmount, designAmount,
      websiteTakenDate: takenDate,
      websiteExpiryDate: expiryDate,
      websiteRenewAmount: domainAmount + hostingAmount, // auto: domain + hosting
      notes: s(fd, "notes") || null,
    },
  });
  // accountants can upload the client's signed SLA from Edit info
  if (u.role === "ACCOUNTANT") await attachClientSla(fd, id, name, u.name);
  revalidatePath("/accounts");
  revalidatePath(`/accounts/${id}`);
  redirect(`/accounts/${id}?saved=1`);
}

// Accountant logs a follow-up on a CLIENT (with their name + optional next date).
// Appended to the client's followupLog JSON. Also usable to just set the next date.
export async function logClientFollowup(fd: FormData) {
  const u = await getCurrentUser();
  if (!u || !["ACCOUNTANT", "SUPER_ADMIN"].includes(u.role)) redirect("/");
  const id = s(fd, "id");
  const back = s(fd, "return") || (id ? `/accounts/${id}` : "/accounts");
  if (!id) redirect(back);
  const note = s(fd, "note");
  const next = s(fd, "next");
  if (!note && !next) redirect(back);
  const client = await prisma.client.findUnique({ where: { id }, select: { followupLog: true } });
  let log: { date: string; time?: string; by: string; note: string; next?: string; nextTime?: string; via?: string }[] = [];
  try { const arr = JSON.parse(client?.followupLog || "[]"); if (Array.isArray(arr)) log = arr; } catch { /* ignore */ }
  // Date and time of the follow-up: what was entered on the form (it is filled with "now" and
  // can be corrected), else now by the clock in India (the server itself may run on UTC).
  const now = new Date();
  const today = now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); // YYYY-MM-DD
  const isTime = (v: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  const formDate = s(fd, "date");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(formDate) && formDate <= today ? formDate : today;
  const time = isTime(s(fd, "time")) ? s(fd, "time") : now.toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false }); // HH:MM
  const nextTime = next && isTime(s(fd, "nextTime")) ? s(fd, "nextTime") : "";
  // Phone / WhatsApp follow-ups are kept apart; forms that do not send a type save as before.
  const via = ["PHONE", "WHATSAPP"].includes(s(fd, "via")) ? s(fd, "via") : "";
  if (note) log.push({ date, time, by: u.name, note, next, ...(nextTime ? { nextTime } : {}), ...(via ? { via } : {}) });
  await prisma.client.update({ where: { id }, data: { followupLog: JSON.stringify(log) } });
  // "Follow up again on": the client's next follow-up — the newest date replaces the older one
  if (/^\d{4}-\d{2}-\d{2}$/.test(next)) await setClientFollowupDate(id, next);
  revalidatePath("/accounts");
  revalidatePath(`/accounts/${id}`);
  if (next) { revalidatePath("/reminders"); revalidatePath("/"); }
  // The Follow-up popup stays open after a save (it is closed with its Close button): no
  // redirect then — the page it sits on is refreshed in place and shows the new follow-up.
  if (s(fd, "stay") === "1") { revalidatePath(back.split("?")[0]); return; }
  redirect(back);
}

// Accountant updates just a client's website / hosting / renewal info (from the
// Website renewals page or the client profile). Kept separate so it can be inline.
export async function updateClientWebsite(fd: FormData) {
  const u = await getCurrentUser();
  if (!u || !["ACCOUNTANT", "SUPER_ADMIN"].includes(u.role)) redirect("/");
  const id = s(fd, "id");
  const back = s(fd, "return") || "/renewals";
  if (!id) redirect(back);
  await prisma.client.update({
    where: { id },
    data: {
      websiteName: s(fd, "websiteName"),
      websiteDomain: s(fd, "websiteDomain"),
      hostingTaken: s(fd, "hostingTaken") === "yes",
      websiteTakenDate: s(fd, "websiteTakenDate"),
      websiteExpiryDate: s(fd, "websiteExpiryDate"),
      websiteRenewAmount: n(fd, "websiteRenewAmount"),
    },
  });
  revalidatePath("/renewals");
  revalidatePath(`/accounts/${id}`);
  redirect(back);
}

// Add a website by typing the client name: match an existing client (case-insensitive)
// or create a new one, then save the website/hosting/renewal details onto it.
export async function addClientWebsite(fd: FormData) {
  const u = await getCurrentUser();
  if (!u || !["ACCOUNTANT", "SUPER_ADMIN"].includes(u.role)) redirect("/");
  const clientName = s(fd, "clientName");
  const back = s(fd, "return") || "/renewals";
  if (!clientName) redirect(`${back}?err=client`);
  const key = clientName.trim().toLowerCase();
  const match = (await prisma.client.findMany({ select: { id: true, name: true } })).find((c) => c.name.trim().toLowerCase() === key);
  let clientId: string;
  if (match) {
    clientId = match.id;
  } else {
    const created = await prisma.client.create({ data: { code: await nextClientCode(), name: clientName, status: "ACTIVE" } });
    clientId = created.id;
  }
  // Services list (Domain / Hosting + SSL / Website Designing / custom); Domain & Hosting drive
  // their amounts + the auto renewal, expiry = register date + 1 year.
  const svc = fd.getAll("svc").map((v) => String(v).trim()).filter(Boolean);
  const domainTaken = svc.includes("Domain");
  const hostingTaken = svc.includes("Hosting + SSL");
  const designTaken = svc.includes("Website Designing");
  const domainAmount = domainTaken ? Math.max(0, n(fd, "domainAmount")) : 0;
  const hostingAmount = hostingTaken ? Math.max(0, n(fd, "hostingAmount")) : 0;
  const designAmount = designTaken ? Math.max(0, n(fd, "designAmount")) : 0;
  const takenDate = s(fd, "websiteTakenDate");
  const expiryDate = (() => { if (!takenDate) return ""; const d = new Date(takenDate + "T00:00:00Z"); if (isNaN(d.getTime())) return ""; d.setUTCFullYear(d.getUTCFullYear() + 1); return d.toISOString().slice(0, 10); })();
  await prisma.client.update({
    where: { id: clientId },
    data: {
      websiteDomain: s(fd, "websiteDomain"),
      websiteServices: JSON.stringify(svc),
      domainTaken, domainAmount,
      hostingTaken, hostingAmount, designAmount,
      websiteTakenDate: takenDate,
      websiteExpiryDate: expiryDate,
      websiteRenewAmount: domainAmount + hostingAmount,
    },
  });
  revalidatePath("/renewals");
  revalidatePath(`/accounts/${clientId}`);
  redirect(back);
}

// Accountant deletes a client from the finance area. Cascades to invoices/payments —
// destructive, so the UI confirms first.
export async function deleteClientFinance(fd: FormData) {
  const u = await getCurrentUser();
  // Delete is Super Admin only — accountants can raise/manage but not delete clients.
  if (!u || !["SUPER_ADMIN"].includes(u.role)) redirect("/");
  const id = s(fd, "id");
  if (id) { try { await prisma.client.delete({ where: { id } }); } catch { /* already gone */ } }
  revalidatePath("/accounts");
  revalidatePath("/");
  redirect("/accounts?deleted=1");
}

// ---- Expenses (for company-wise Profit & Loss) -------------------------------------------
const FINANCE_ROLES = ["ACCOUNTANT", "SUPER_ADMIN"];
export async function addExpense(fd: FormData) {
  const u = await getCurrentUser();
  if (!u || !FINANCE_ROLES.includes(u.role)) redirect("/");
  const amount = Math.max(0, n(fd, "amount"));
  const category = s(fd, "category") || "Misc";
  if (amount <= 0) redirect(s(fd, "return") || "/expenses");
  await prisma.expense.create({ data: {
    company: s(fd, "company"), category, vendor: s(fd, "vendor"),
    amount, date: s(fd, "date") || new Date().toISOString().slice(0, 10),
    notes: s(fd, "notes"), by: u.name,
  } });
  revalidatePath("/expenses"); revalidatePath("/profit-loss");
  redirect(`${s(fd, "return") || "/expenses"}?added=1`);
}
export async function deleteExpense(fd: FormData) {
  const u = await getCurrentUser();
  // Delete is Super Admin only (same as clients/invoices).
  if (!u || !["SUPER_ADMIN"].includes(u.role)) redirect("/");
  const id = s(fd, "id");
  if (id) { try { await prisma.expense.delete({ where: { id } }); } catch { /* gone */ } }
  revalidatePath("/expenses"); revalidatePath("/profit-loss");
  redirect(`${s(fd, "return") || "/expenses"}?deleted=1`);
}

// Edit a client from the account-management side ("Edit info"): the admins, and an account
// manager for the clients they manage. Saving changes only what this form carries — what the
// accounts team keeps on the same client (monthly amount, their own services such as Domain /
// Hosting / GMB, service notes) is left exactly as it is.
export async function updateClient(fd: FormData) {
  const me = await getCurrentUser();
  const admin = !!me && (me.role === "SUPER_ADMIN" || me.role === "SUB_ADMIN");
  if (!me || !(admin || ["AM_HEAD", "ACCOUNT_MANAGER", "DM_EXEC"].includes(me.role))) redirect("/");
  const id = s(fd, "id");
  if (!id) throw new Error("Missing client id");
  const existing = await prisma.client.findUnique({ where: { id }, include: { services: true } });
  if (!existing) redirect("/clients");
  const ownOnly = !!ownClientsOf(me);
  if (ownOnly && !(await managesClient(me!.id, id))) redirect("/clients"); // not their client
  // an account manager cannot hand the client to someone else from here
  if (ownOnly) fd.set("accountManagerId", existing!.accountManagerId ?? "");
  // who the client is shared with changes only when an admin / AM head saves the form that shows it
  const keepShared = ownOnly || !fd.has("sharedAm_set");
  if (keepShared) fd.delete("sharedAmIds");
  const scalars = clientScalars(fd);
  if (!scalars.name) throw new Error("Client name is required");

  // the form has no monthly-amount box: keep the saved amount (it used to be reset to 0)
  await prisma.client.update({ where: { id }, data: { ...scalars, monthlyRetainer: fd.has("monthlyRetainer") ? scalars.monthlyRetainer : existing!.monthlyRetainer } });

  const { services, deliverables, assignments } = parseServiceBlock(fd, id);
  // Services: add what was ticked and is not there yet, remove what was un-ticked, leave the
  // rest (and their saved details) alone — nothing the accounts side added is wiped.
  const have = new Set(existing!.services.map((x) => x.service));
  const wanted = new Set<string>(services);
  const toCreate = services.filter((k) => !have.has(k) && !(SERVICE_ALIAS[k] && have.has(SERVICE_ALIAS[k])));
  const toDelete: string[] = [];
  for (const k of SERVICE_KEYS) {
    if (wanted.has(k)) continue;
    if (have.has(k)) toDelete.push(k);
    if (SERVICE_ALIAS[k] && have.has(SERVICE_ALIAS[k])) toDelete.push(SERVICE_ALIAS[k]);
  }
  await prisma.$transaction([
    ...(toDelete.length ? [prisma.clientService.deleteMany({ where: { clientId: id, service: { in: toDelete } } })] : []),
    prisma.deliverable.deleteMany({ where: { clientId: id } }),
    prisma.assignment.deleteMany({ where: { clientId: id, ...(keepShared ? { department: { not: SHARED_AM } } : {}) } }),
  ]);
  if (toCreate.length) await prisma.clientService.createMany({ data: toCreate.map((svc) => ({ clientId: id, service: svc, detail: serviceDetail(fd, svc) })) });
  // the typed descriptors (website type, branding scope, "other") follow the form
  for (const svc of services) {
    const detail = serviceDetail(fd, svc);
    if (detail !== null && have.has(svc)) await prisma.clientService.updateMany({ where: { clientId: id, service: svc }, data: { detail } });
  }
  if (deliverables.length) await prisma.deliverable.createMany({ data: deliverables });
  if (assignments.length) await prisma.assignment.createMany({ data: assignments });

  revalidatePath("/");
  revalidatePath("/clients");
  revalidatePath(`/clients/${id}`);
  redirect(`/clients/${id}`);
}

export async function setClientStatus(fd: FormData) {
  if (!(await isAdmin())) return;
  const id = s(fd, "id");
  const status = s(fd, "status");
  if (id && status) await prisma.client.update({ where: { id }, data: { status } });
  revalidatePath("/clients");
  revalidatePath(`/clients/${id}`);
  revalidatePath("/");
}

export async function deleteClient(fd: FormData) {
  if (!(await isAdmin())) redirect("/");
  const id = s(fd, "id");
  if (id && (await hasInvoices(id))) redirect(`/clients/${id}?nodelete=1`);
  if (id) await prisma.client.delete({ where: { id } });
  revalidatePath("/clients");
  revalidatePath("/");
  redirect("/clients");
}

export async function createUpdate(fd: FormData) {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  const picked = s(fd, "clientId");
  // Video team: a pick like "name:Digital Hat" (the agency's own brands, names the team added)
  // is kept as a name on the update — there is no client record for it.
  // Anyone can type a new client name the same way ("＋ Add new client" on Update Work).
  const byName = picked.startsWith(NAME_ONLY);
  const clientLabel = byName ? picked.slice(NAME_ONLY.length).replace(/\s+/g, " ").trim().slice(0, 160) : "";
  const clientId = picked.startsWith(NAME_ONLY) ? null : picked;
  // Only the Super Admin may log work on someone else's behalf; everyone else logs as themselves.
  const userId = (me.role === "SUPER_ADMIN" || me.role === "SUB_ADMIN") ? (s(fd, "userId") || me.id) : me.id;
  if ((!clientId && !clientLabel) || !userId) throw new Error("Client and team member are required");

  // Designers / editors send several kinds at once (Banner 3, Logo 2 …): one update per kind.
  let kinds: { workType: string; quantity: number }[] = [];
  try {
    const arr = JSON.parse(s(fd, "items") || "[]");
    if (Array.isArray(arr)) kinds = arr.map((x) => ({ workType: String(x?.workType ?? "").slice(0, 40), quantity: Math.round(Number(x?.quantity)) }))
      .filter((x) => x.workType && Number.isFinite(x.quantity) && x.quantity > 0 && x.quantity <= 200).slice(0, 20);
  } catch { /* ignore */ }
  if (!kinds.length) kinds = [{ workType: s(fd, "workType") || "task", quantity: Math.max(1, n(fd, "quantity")) }];

  for (const k of kinds) await prisma.workUpdate.create({
    data: {
      clientId, clientLabel, userId,
      date: s(fd, "date") ? new Date(s(fd, "date")) : new Date(),
      workType: k.workType,
      quantity: k.quantity,
      status: s(fd, "status") || "COMPLETED",
      title: s(fd, "title") || null,
      detail: s(fd, "detail") || null,
      proofLink: s(fd, "proofLink") || null,
      notes: [s(fd, "notes"), s(fd, "effect") ? `Outcome: ${s(fd, "effect")}` : ""].filter(Boolean).join(" · ") || null,
      keyword: s(fd, "keyword") || null,
      prevPosition: fd.get("prevPosition") ? n(fd, "prevPosition") : null,
      currPosition: fd.get("currPosition") ? n(fd, "currPosition") : null,
      followUpDate: s(fd, "followUpDate") ? new Date(s(fd, "followUpDate")) : null,
    },
  });

  revalidatePath("/");
  revalidatePath("/updates");
  revalidatePath("/design-team");
  revalidatePath("/video-team");
  // designers / video editors stay on their Update Work page and see the line they just added
  if (s(fd, "back") === "updates") redirect("/updates?saved=1");
  if (!clientId) redirect("/updates"); // logged for one of our own brands: there is no client page
  revalidatePath(`/clients/${clientId}`);
  redirect(`/clients/${clientId}`);
}

// ---- Authentication ----
// Which roles may sign in through each portal.
// Management portal = Super Admin only. Everyone else uses the Team portal.
const MANAGEMENT_ROLES = ["SUPER_ADMIN", "SUB_ADMIN"];
// Sub Admin is included in staff too, so the emailed set-password invite (/staff) works for them.
const STAFF_ROLES = ["SUB_ADMIN", "SALES_HEAD", "SALES_EXEC", "AM_HEAD", "ACCOUNT_MANAGER", "DM_HEAD", "DM_EXEC", "SEO_HEAD", "SEO", "DESIGNER", "EDITOR", "DEV_HEAD", "WEB_DEV", "ACCOUNTANT", "STUDIO_HEAD", "VIDEOGRAPHER"];

export async function login(fd: FormData) {
  const email = s(fd, "email").toLowerCase();
  const password = s(fd, "password");
  const next = s(fd, "next") || "/";
  const portal = s(fd, "portal") === "staff" ? "staff" : "management";
  const base = portal === "staff" ? "/staff" : "/login";
  const nextQ = next !== "/" ? `&next=${encodeURIComponent(next)}` : "";
  if (!email || !password) throw new Error("Email and password are required");

  const user = await prisma.user.findFirst({ where: { email: { equals: email } } });
  if (!user || !user.active || !verifyPassword(password, user.passwordHash)) {
    redirect(`${base}?error=1${nextQ}`);
  }

  // credentials are valid — but they must match this portal
  const allowed = portal === "staff" ? STAFF_ROLES : MANAGEMENT_ROLES;
  if (!allowed.includes(user.role)) {
    redirect(`${base}?error=2${nextQ}`);
  }

  const token = await signSession({ uid: user.id, name: user.name, role: user.role });
  const store = await cookies();
  store.set(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production",
    path: "/", maxAge: 60 * 60 * 24 * 7,
  });
  // A fresh login must never inherit a prior "View as" session — otherwise the home
  // page resolves to the impersonated employee's board instead of the real user's.
  store.delete(IMPERSONATE_COOKIE);
  redirect(next.startsWith("/") ? next : "/");
}

// First-time users set their OWN password. Works only for an account the admin has
// created but that has no password yet (passwordHash null). After setting, auto sign-in.
export async function activateAccount(fd: FormData) {
  const email = s(fd, "email").toLowerCase();
  const password = s(fd, "password");
  const confirm = s(fd, "confirm");
  const portal = s(fd, "portal") === "staff" ? "staff" : "management";
  const base = portal === "staff" ? "/staff" : "/login";
  const err = (reason: string) => redirect(`${base}?acterr=${reason}`);
  if (!email || !password) err("missing");
  if (password.length < 6) err("short");
  if (password !== confirm) err("match");
  const user = await prisma.user.findFirst({ where: { email: { equals: email } } });
  if (!user) err("nouser");
  if (user!.passwordHash) err("exists");
  const allowed = portal === "staff" ? STAFF_ROLES : MANAGEMENT_ROLES;
  if (!allowed.includes(user!.role)) err("portal");
  await prisma.user.update({ where: { id: user!.id }, data: { passwordHash: hashPassword(password), active: true } });
  const token = await signSession({ uid: user!.id, name: user!.name, role: user!.role });
  const store = await cookies();
  store.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 7 });
  store.delete(IMPERSONATE_COOKIE);
  redirect("/");
}

// Super Admin resets a user's password → clears it so the user sets a new one on next login.
export async function resetUserPassword(fd: FormData) {
  const me = await userIn(["SUPER_ADMIN", "SUB_ADMIN"]);
  if (!me) return;
  const id = s(fd, "id");
  if (id && (await protectsOwner(me, id))) return; // a Sub Admin cannot reset the Super Admin's password
  if (id) await prisma.user.update({ where: { id }, data: { passwordHash: null } });
  revalidatePath("/team");
}

export async function logout() {
  // Send team members back to the Team Portal (/staff); only admins use /login.
  const me = await getCurrentUser().catch(() => null);
  const isAdmin = !!me && (me.role === "SUPER_ADMIN" || me.role === "SUB_ADMIN");
  const store = await cookies();
  store.delete(SESSION_COOKIE);
  store.delete(IMPERSONATE_COOKIE);
  redirect(isAdmin ? "/login" : "/staff");
}

// ---- Super Admin "View as employee" (impersonation) — stays signed in as admin underneath ----
export async function impersonate(fd: FormData) {
  const real = await getRealUser();
  if (!real || !(real.role === "SUPER_ADMIN" || real.role === "SUB_ADMIN")) redirect("/");
  const userId = s(fd, "userId");
  if (userId && real.role === "SUB_ADMIN") {
    // a Sub Admin can "view as" only digital-marketing staff — not the owner, another admin, accounts or sales
    const t = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (!t || ["SUPER_ADMIN", "SUB_ADMIN", "ACCOUNTANT", "SALES_HEAD", "SALES_EXEC"].includes(t.role)) redirect("/team");
  }
  if (userId && userId !== real.id) {
    const store = await cookies();
    store.set(IMPERSONATE_COOKIE, await signImpersonation(userId), { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 8 });
  }
  redirect("/");
}
export async function stopImpersonate() {
  const store = await cookies();
  store.delete(IMPERSONATE_COOKIE);
  redirect("/team");
}

// ---- Team management ----
export async function createUser(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !(me.role === "SUPER_ADMIN" || me.role === "SUB_ADMIN")) return;
  const name = s(fd, "name");
  const role = s(fd, "role");
  if (!name || !role) throw new Error("Name and role are required");
  if (role === "SUPER_ADMIN" && me.role !== "SUPER_ADMIN") return; // only the owner can create a Super Admin
  const password = s(fd, "password");
  const email = s(fd, "email").toLowerCase() || null;
  // One login per email: if this email already has an account, say so instead of crashing.
  if (email) {
    const existing = await prisma.user.findFirst({ where: { email }, select: { name: true } });
    if (existing) redirect(`/team?mail=exists&to=${encodeURIComponent(existing.name)}&email=${encodeURIComponent(email)}`);
  }
  await prisma.user.create({
    data: { name, role, email, phone: s(fd, "phone") || null, passwordHash: password ? hashPassword(password) : null },
  });
  // Email the new member an invite to set their own password — and tell the admin on the Team
  // page whether it really went (sent / not sent, with the reason), instead of failing silently.
  let mail = "";
  if (email && !password) {
    if (!emailConfigured()) mail = "off";
    else { const r = await sendEmailResult(email, "You've been given access to WebRocz CRM", inviteEmailHtml(name, email)); mail = r.ok ? "invited" : `fail&why=${encodeURIComponent(r.error)}`; }
  }
  revalidatePath("/team");
  redirect(mail ? `/team?mail=${mail}&to=${encodeURIComponent(name)}` : "/team");
}

// Super Admin re-sends the "set your password" invite email to a pending member.
export async function resendInvite(fd: FormData) {
  if (!(await isAdmin())) return;
  const u = await prisma.user.findUnique({ where: { id: s(fd, "id") } });
  let mail = "";
  if (u?.email && !u.passwordHash) {
    const r = await sendEmailResult(u.email, "Set your password — WebRocz CRM", inviteEmailHtml(u.name, u.email));
    mail = r.ok ? "invited" : `fail&why=${encodeURIComponent(r.error)}`;
  }
  revalidatePath("/team");
  redirect(mail ? `/team?mail=${mail}&to=${encodeURIComponent(u?.name ?? "")}` : "/team");
}

// Team page → "Send test email": sends a test to the admin's own login email, so the email
// set-up can be checked without creating a member.
export async function sendTestEmail() {
  const me = await getCurrentUser();
  if (!me || !(me.role === "SUPER_ADMIN" || me.role === "SUB_ADMIN")) redirect("/");
  if (!me.email) redirect(`/team?mail=fail&why=${encodeURIComponent("Your own login has no email address.")}`);
  const r = await sendEmailResult(me.email!, "WebRocz CRM — test email", `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111827">This is a test from the WebRocz CRM. Invite emails are working.</div>`);
  redirect(r.ok ? `/team?mail=test&to=${encodeURIComponent(me.email!)}` : `/team?mail=fail&why=${encodeURIComponent(r.error)}`);
}

export async function toggleUserActive(fd: FormData) {
  const me = await userIn(["SUPER_ADMIN", "SUB_ADMIN"]);
  if (!me) return;
  const id = s(fd, "id");
  if (!id || id === me.id || (await protectsOwner(me, id))) return; // not yourself, and a Sub Admin cannot switch off the Super Admin
  const u = await prisma.user.findUnique({ where: { id } });
  if (u) await prisma.user.update({ where: { id }, data: { active: !u.active } });
  revalidatePath("/team");
}

// Super Admin edits a team member's details.
export async function updateUser(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !(me.role === "SUPER_ADMIN" || me.role === "SUB_ADMIN")) return;
  const id = s(fd, "id");
  const name = s(fd, "name");
  const role = s(fd, "role");
  if (!id || !name || !role) return;
  if (me.role !== "SUPER_ADMIN") {
    const target = await prisma.user.findUnique({ where: { id }, select: { role: true } });
    if (target?.role === "SUPER_ADMIN" || role === "SUPER_ADMIN") return; // a Sub Admin can't edit or create the owner
  }
  // "Set password" (Team → Edit): the admin gives access by hand. Blank = the password stays.
  const newPassword = String(fd.get("newPassword") ?? "");
  if (newPassword && newPassword.length < 6) redirect(`/team?mail=fail&why=${encodeURIComponent(`${name}'s password was not changed — it needs at least 6 characters.`)}`);
  // "Team lead" tick (Team → Edit): only a Designer or a Video Editor can be one, one per team.
  const leadRole = role === "DESIGNER" || role === "EDITOR";
  const lead = fd.has("teamLead_set") ? leadRole && fd.get("teamLead") === "on" : undefined;
  if (lead) await prisma.user.updateMany({ where: { role, teamLead: true, id: { not: id } }, data: { teamLead: false } });
  await prisma.user.update({
    where: { id },
    data: { name, role, email: s(fd, "email").toLowerCase() || null, phone: s(fd, "phone") || null, ...(lead === undefined ? (leadRole ? {} : { teamLead: false }) : { teamLead: lead }), ...(newPassword ? { passwordHash: hashPassword(newPassword), active: true } : {}) },
  });
  revalidatePath("/team");
  revalidatePath("/", "layout");
  if (newPassword) redirect(`/team?mail=pwset&to=${encodeURIComponent(name)}`);
}

// Super Admin permanently deletes a team member (can't delete yourself).
export async function deleteUser(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !(me.role === "SUPER_ADMIN" || me.role === "SUB_ADMIN")) return;
  const id = s(fd, "id");
  if (!id || id === me.id) return; // no self-delete
  const target = await prisma.user.findUnique({ where: { id }, select: { role: true } });
  if (target?.role === "SUPER_ADMIN" && me.role !== "SUPER_ADMIN") return; // only the owner can remove a Super Admin
  // clear the one blocking relation (WorkUpdate has no cascade); optional relations SetNull, others Cascade.
  await prisma.workUpdate.deleteMany({ where: { userId: id } });
  await prisma.client.updateMany({ where: { accountManagerId: id }, data: { accountManagerId: null } });
  await prisma.user.delete({ where: { id } });
  revalidatePath("/team");
}

// ---- Billing (Super Admin) ----
export async function generateInvoices(fd: FormData) {
  if (!(await userIn(["SUPER_ADMIN"]))) return;
  const month = s(fd, "month");
  if (!month) throw new Error("Month is required");

  const clients = await prisma.client.findMany({
    where: { status: "ACTIVE", monthlyRetainer: { gt: 0 } },
    include: { invoices: { where: { month } } },
    orderBy: { code: "asc" },
  });

  // sequence for invoice numbers within the month
  const existing = await prisma.invoice.count({ where: { month } });
  let seq = existing;

  const toCreate = clients
    .filter((c) => c.invoices.length === 0)
    .map((c) => {
      seq++;
      return {
        clientId: c.id,
        number: `INV-${month}-${String(seq).padStart(4, "0")}`,
        month,
        amount: c.monthlyRetainer,
        status: "PENDING",
      };
    });

  if (toCreate.length) await prisma.invoice.createMany({ data: toCreate });
  revalidatePath("/billing", "layout");
}

// Backfill an invoice for every month from each active client's onboarding up to now.
const APPROVERS = ["SUPER_ADMIN", "SUB_ADMIN", "AM_HEAD", "SEO_HEAD", "DEV_HEAD"]; // same as the Approvals page

export async function generateAllInvoices() {
  if (!(await userIn(["SUPER_ADMIN"]))) return;
  const clients = await prisma.client.findMany({
    where: { status: "ACTIVE", monthlyRetainer: { gt: 0 } },
    include: { invoices: true },
    orderBy: { code: "asc" },
  });
  const now = new Date();
  const seqByMonth = new Map<string, number>();
  const existingAll = await prisma.invoice.findMany({ select: { month: true } });
  for (const e of existingAll) seqByMonth.set(e.month, (seqByMonth.get(e.month) ?? 0) + 1);

  const toCreate: { clientId: string; number: string; month: string; amount: number; status: string }[] = [];
  for (const c of clients) {
    const have = new Set(c.invoices.map((x) => x.month));
    const cur = new Date(c.onboardDate.getFullYear(), c.onboardDate.getMonth(), 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 1);
    while (cur <= end) {
      const month = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, "0")}`;
      if (!have.has(month)) {
        const seq = (seqByMonth.get(month) ?? 0) + 1;
        seqByMonth.set(month, seq);
        toCreate.push({ clientId: c.id, number: `INV-${month}-${String(seq).padStart(4, "0")}`, month, amount: c.monthlyRetainer, status: "PENDING" });
      }
      cur.setMonth(cur.getMonth() + 1);
    }
  }
  if (toCreate.length) await prisma.invoice.createMany({ data: toCreate });
  revalidatePath("/billing", "layout");
}

// Open a month's invoice — create it (unpaid) if it doesn't exist yet — then go to it.
export async function viewMonthInvoice(fd: FormData) {
  if (!(await userIn(["SUPER_ADMIN"]))) return;
  const clientId = s(fd, "clientId");
  const month = s(fd, "month");
  if (!clientId || !month) return;
  let inv = await prisma.invoice.findUnique({ where: { clientId_month: { clientId, month } } });
  if (!inv) {
    const client = await prisma.client.findUnique({ where: { id: clientId }, select: { monthlyRetainer: true } });
    const seq = (await prisma.invoice.count({ where: { month } })) + 1;
    inv = await prisma.invoice.create({
      data: { clientId, month, number: `INV-${month}-${String(seq).padStart(4, "0")}`, amount: client?.monthlyRetainer ?? 0, status: "PENDING" },
    });
  }
  redirect(`/billing/invoice/${inv.id}`);
}

// One-click: mark a client's month paid/unpaid. Creates the invoice if needed.
export async function toggleMonthPayment(fd: FormData) {
  if (!(await userIn(["SUPER_ADMIN"]))) return;
  const clientId = s(fd, "clientId");
  const month = s(fd, "month");
  if (!clientId || !month) return;

  const existing = await prisma.invoice.findUnique({ where: { clientId_month: { clientId, month } } });
  if (existing) {
    const paid = existing.status !== "PAID";
    await prisma.invoice.update({ where: { id: existing.id }, data: { status: paid ? "PAID" : "PENDING", paidAt: paid ? new Date() : null } });
  } else {
    const client = await prisma.client.findUnique({ where: { id: clientId }, select: { monthlyRetainer: true } });
    if (!client) return;
    const seq = (await prisma.invoice.count({ where: { month } })) + 1;
    await prisma.invoice.create({
      data: { clientId, month, number: `INV-${month}-${String(seq).padStart(4, "0")}`, amount: client.monthlyRetainer, status: "PAID", paidAt: new Date() },
    });
  }
  revalidatePath("/billing", "layout");
}

export async function setInvoicePaid(fd: FormData) {
  if (!(await userIn(["SUPER_ADMIN"]))) return;
  const id = s(fd, "id");
  const paid = s(fd, "paid") === "true";
  if (id) await prisma.invoice.update({ where: { id }, data: { status: paid ? "PAID" : "PENDING", paidAt: paid ? new Date() : null } });
  revalidatePath("/billing", "layout");
}

// ---- Meta Ads daily campaign entry (AM) ----
export async function saveClientCampaigns(fd: FormData) {
  if (!(await userIn(CLIENT_TEAM))) return;
  const clientId = s(fd, "clientId");
  const date = s(fd, "date");
  if (!clientId || !date) throw new Error("Client and date are required");

  const active = (s(fd, "active") || "").split(",").filter(Boolean); // selected campaign types
  const TYPES = ["LEAD", "CALLS", "WHATSAPP", "AWARENESS", "SALE"];

  for (const type of TYPES) {
    if (active.includes(type)) {
      const data = {
        results: n(fd, `${type}_results`),
        spent: n(fd, `${type}_spent`),
        conversions: n(fd, `${type}_conversions`),
        saleValue: n(fd, `${type}_saleValue`),
        ordersConverted: n(fd, `${type}_ordersConverted`),
      };
      await prisma.campaignEntry.upsert({
        where: { clientId_date_type: { clientId, date, type } },
        update: data,
        create: { clientId, date, type, ...data },
      });
    } else {
      // campaign deselected → remove any existing entry for this date
      await prisma.campaignEntry.deleteMany({ where: { clientId, date, type } });
    }
  }
  revalidatePath("/ads");
}

function prevDay(date: string) {
  const d = new Date(date + "T00:00:00");
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export async function copyAdsYesterday(fd: FormData) {
  if (!(await userIn(CLIENT_TEAM))) return;
  const date = s(fd, "date"); const amId = s(fd, "amId");
  if (!date) return;
  const yKey = prevDay(date);
  const clients = await prisma.client.findMany({ where: { status: { not: "UPCOMING" }, ...(amId ? managedBy(amId) : {}) }, select: { id: true } });
  const ids = clients.map((c) => c.id);
  const yEntries = await prisma.campaignEntry.findMany({ where: { clientId: { in: ids }, date: yKey } });
  for (const e of yEntries) {
    const exists = await prisma.campaignEntry.findUnique({ where: { clientId_date_type: { clientId: e.clientId, date, type: e.type } } });
    if (!exists) await prisma.campaignEntry.create({ data: { clientId: e.clientId, date, type: e.type, results: 0, spent: 0, conversions: 0, saleValue: 0, ordersConverted: 0 } });
  }
  revalidatePath("/ads");
}

export async function copySmoYesterday(fd: FormData) {
  if (!(await userIn(CLIENT_TEAM))) return;
  const date = s(fd, "date"); const amId = s(fd, "amId");
  if (!date) return;
  const yKey = prevDay(date);
  const clients = await prisma.client.findMany({ where: { status: { not: "UPCOMING" }, ...(amId ? managedBy(amId) : {}) }, select: { id: true } });
  const ids = clients.map((c) => c.id);
  const yPosts = await prisma.socialPost.findMany({ where: { clientId: { in: ids }, date: yKey } });
  for (const p of yPosts) {
    const already = await prisma.socialPost.count({ where: { clientId: p.clientId, date } });
    if (already > 0) continue; // don't duplicate if today already has posts for this client
    await prisma.socialPost.create({ data: { clientId: p.clientId, date, platform: p.platform, postType: p.postType, link: "", status: "SCHEDULED", slot: p.slot } });
  }
  revalidatePath("/smo");
}

export async function saveClientPosts(fd: FormData) {
  if (!(await userIn(CLIENT_TEAM))) return;
  const clientId = s(fd, "clientId");
  const date = s(fd, "date");
  if (!clientId || !date) throw new Error("Client and date are required");

  type P = { platform: string; postType: string; link: string; status: string };
  let posts: P[] = [];
  try { posts = JSON.parse(s(fd, "payload") || "[]"); } catch { posts = []; }

  // replace all of this client's posts for the day
  await prisma.socialPost.deleteMany({ where: { clientId, date } });
  if (posts.length) {
    await prisma.socialPost.createMany({
      data: posts.map((p, i) => ({
        clientId, date,
        platform: p.platform,
        postType: p.postType || "Post",
        link: p.link || "",
        status: ["POSTED", "SCHEDULED", "DRAFT", "PENDING"].includes(p.status) ? p.status : "SCHEDULED",
        slot: i,
      })),
    });
  }
  revalidatePath("/smo");
}

function localDayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export async function clockIn() {
  const u = await getCurrentUser();
  if (!u) return;
  const open = await prisma.timeSession.findFirst({ where: { userId: u.id, endedAt: null } });
  if (open) return; // already clocked in
  await prisma.timeSession.create({ data: { userId: u.id, date: localDayKey() } });
  revalidatePath("/", "layout");
}

export async function clockOut() {
  const u = await getCurrentUser();
  if (!u) return;
  const open = await prisma.timeSession.findFirst({ where: { userId: u.id, endedAt: null }, orderBy: { startedAt: "desc" } });
  if (!open) return;
  const now = new Date();
  const seconds = Math.max(0, Math.round((now.getTime() - open.startedAt.getTime()) / 1000));
  await prisma.timeSession.update({ where: { id: open.id }, data: { endedAt: now, seconds } });
  revalidatePath("/", "layout");
}

export async function addClientContact(fd: FormData) {
  if (!(await userIn(CLIENT_TEAM))) return;
  const clientId = s(fd, "clientId");
  const name = s(fd, "name");
  if (!clientId || !name) return;
  await prisma.clientContact.create({
    data: { clientId, name, role: s(fd, "role"), phone: s(fd, "phone"), email: s(fd, "email") },
  });
  revalidatePath(`/clients/${clientId}`);
}

export async function deleteClientContact(fd: FormData) {
  if (!(await isAdmin())) return;
  const id = s(fd, "id");
  const clientId = s(fd, "clientId");
  if (id) await prisma.clientContact.delete({ where: { id } });
  if (clientId) revalidatePath(`/clients/${clientId}`);
}

export async function setRenewalDate(fd: FormData) {
  if (!(await userIn(CLIENT_TEAM))) return;
  const clientId = s(fd, "clientId");
  if (!clientId) return;
  await prisma.client.update({ where: { id: clientId }, data: { renewalDate: s(fd, "renewalDate") } });
  revalidatePath(`/clients/${clientId}`);
}

// ---- Task assignment (head → team member) ----
const ASSIGNER = ["SUPER_ADMIN", "SUB_ADMIN", "AM_HEAD", "SEO_HEAD", "DEV_HEAD"];

export async function createTask(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !ASSIGNER.includes(me.role)) redirect("/");
  const title = s(fd, "title");
  const assignedToId = s(fd, "assignedToId");
  if (!title || !assignedToId) return;
  await prisma.task.create({
    data: {
      title, detail: s(fd, "detail"),
      assignedById: me!.id, assignedToId,
      clientId: s(fd, "clientId") || null,
      priority: s(fd, "priority") || "MEDIUM",
      dueDate: s(fd, "dueDate"),
      ...(await taskFile(fd)),
    },
  });
  revalidatePath("/tasks");
  if (s(fd, "redirectTo") === "1") redirect("/tasks");
}

// Optional file attached to a task (brief / reference) — saved under /public/uploads/tasks.
async function taskFile(fd: FormData): Promise<{ fileUrl: string; fileName: string }> {
  const f = fd.get("file");
  const fileUrl = await saveClientUpload(f, "tasks");
  return { fileUrl, fileName: fileUrl && f && typeof f !== "string" ? (f as File).name || "file" : "" };
}

// Any team member can add a task for THEMSELVES (a personal to-do), no assigner role needed.
export async function createMyTask(fd: FormData) {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  const title = s(fd, "title");
  if (!title) redirect("/tasks");
  await prisma.task.create({
    data: {
      title, detail: s(fd, "detail"),
      assignedById: me.id, assignedToId: me.id,
      clientId: s(fd, "clientId") || null,
      priority: s(fd, "priority") || "MEDIUM",
      dueDate: s(fd, "dueDate"),
      seen: true, // self-created, so it's not "new"
      ...(await taskFile(fd)),
    },
  });
  revalidatePath("/tasks");
  redirect("/tasks");
}

export async function setTaskStatus(fd: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = s(fd, "id");
  const status = s(fd, "status");
  if (!id || !status) return;
  const t = await prisma.task.findUnique({ where: { id } });
  if (!t) return;
  // only the assignee or an assigner can change status
  if (t.assignedToId !== me.id && !ASSIGNER.includes(me.role)) return;
  await prisma.task.update({ where: { id }, data: { status, seen: true } });
  revalidatePath("/tasks");
}

export async function markTaskSeen(fd: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = s(fd, "id");
  if (id) await prisma.task.updateMany({ where: { id, assignedToId: me.id }, data: { seen: true } }).catch(() => {});
  revalidatePath("/tasks");
}

export async function deleteTask(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !ASSIGNER.includes(me.role)) return;
  const id = s(fd, "id");
  if (id) await prisma.task.delete({ where: { id } });
  revalidatePath("/tasks");
}

export async function approveUpdate(fd: FormData) {
  if (!(await userIn(APPROVERS))) return;
  const id = s(fd, "id");
  if (id) await prisma.workUpdate.update({ where: { id }, data: { status: "APPROVED" } });
  revalidatePath("/approvals");
  revalidatePath("/updates");
}

export async function rejectUpdate(fd: FormData) {
  if (!(await userIn(APPROVERS))) return;
  const id = s(fd, "id");
  if (id) await prisma.workUpdate.update({ where: { id }, data: { status: "IN_PROGRESS" } });
  revalidatePath("/approvals");
  revalidatePath("/updates");
}

export async function createDevProject(fd: FormData) {
  const name = s(fd, "name");
  if (!name) throw new Error("Project name is required");
  const created = await prisma.devProject.create({
    data: {
      name,
      clientId: s(fd, "clientId") || null,
      assignedToId: s(fd, "assignedToId") || null,
      projectType: s(fd, "projectType") || "WEBSITE",
      platform: s(fd, "platform") || "WORDPRESS",
      status: s(fd, "status") || "PLANNING",
      priority: s(fd, "priority") || "MEDIUM",
      progress: Math.max(0, Math.min(100, n(fd, "progress"))),
      dueDate: s(fd, "dueDate"),
      liveUrl: s(fd, "liveUrl"),
      repoUrl: s(fd, "repoUrl"),
      notes: s(fd, "notes"),
    },
  });
  await prisma.devTask.createMany({ data: GO_LIVE_CHECKLIST.map((title, i) => ({ projectId: created.id, title, slot: i, golive: true })) });
  revalidatePath("/projects");
  if (s(fd, "redirectTo") === "1") redirect("/projects");
}

async function actorName() {
  const u = await getCurrentUser();
  return u?.name ?? "Someone";
}
const STATUS_LABEL: Record<string, string> = { PLANNING: "Planning", IN_PROGRESS: "In Progress", REVIEW: "Review", LIVE: "Live", ON_HOLD: "On Hold" };

export async function updateDevProject(fd: FormData) {
  const id = s(fd, "id");
  if (!id) throw new Error("Project id is required");
  const before = await prisma.devProject.findUnique({ where: { id }, include: { client: true } });
  let status = s(fd, "status") || "PLANNING";
  // go-live checklist: a project can be set Live only when every go-live item is ticked
  const goingLive = isLiveStatus(status) && !isLiveStatus(before?.status ?? "");
  let blocked = 0;
  if (goingLive) {
    blocked = await prisma.devTask.count({ where: { projectId: id, golive: true, done: false } });
    if (blocked) status = before?.status ?? "PLANNING";
  }
  const progress = Math.max(0, Math.min(100, n(fd, "progress")));
  // assignment: a form may carry assignedToId (Website Head / Super Admin assigning a developer)
  const hasAssignee = fd.has("assignedToId");
  const newAssignee = s(fd, "assignedToId") || null;
  const assigningNow = hasAssignee && newAssignee && newAssignee !== before?.assignedToId;
  await prisma.devProject.update({
    where: { id },
    data: {
      status: assigningNow && (status === "UNASSIGNED" || before?.status === "UNASSIGNED") ? "ASSIGNED" : status,
      priority: s(fd, "priority") || "MEDIUM", progress, liveUrl: s(fd, "liveUrl"), repoUrl: s(fd, "repoUrl"), notes: s(fd, "notes"),
      ...(hasAssignee ? { assignedToId: newAssignee } : {}),
      ...(goingLive && !blocked ? { liveAt: todayIST() } : {}),
    },
  });
  const actor = await actorName();
  if (blocked) await prisma.devActivity.create({ data: { projectId: id, actor, message: `could not go Live — ${blocked} go-live checklist item${blocked === 1 ? "" : "s"} not ticked` } });
  // live → hand the client over to its account manager and SEO members
  if (goingLive && !blocked && before?.clientId) {
    const seo = await prisma.assignment.findMany({ where: { clientId: before.clientId, department: "SEO" }, select: { userId: true } });
    const to = new Set([before.client?.accountManagerId, ...seo.map((a) => a.userId)].filter(Boolean) as string[]);
    const url = s(fd, "liveUrl") || before.liveUrl;
    await Promise.all([...to].map((uid) => notify(uid, `Website live: ${before.client?.name ?? before.name}`, `${url ? url + " · " : ""}website is live — start SEO / marketing`, `/clients/${before.clientId}`, "emerald")));
  }
  if (assigningNow) {
    const dev = await prisma.user.findUnique({ where: { id: newAssignee! }, select: { name: true } });
    await prisma.devActivity.create({ data: { projectId: id, actor, message: `assigned to ${dev?.name ?? "developer"}` } });
    // notify the developer, the Website Head and Super Admin
    await notify(newAssignee!, `New website project assigned: ${before?.name ?? "Project"}`, `${before?.client?.name ?? ""} · assigned by ${actor}`.trim(), "/projects", "violet");
    const heads = await prisma.user.findMany({ where: { role: { in: ["DEV_HEAD", "SUPER_ADMIN"] }, active: true }, select: { id: true } });
    await Promise.all(heads.map((h) => notify(h.id, `Website project assigned: ${before?.name ?? "Project"}`, `Assigned to ${dev?.name ?? "developer"}`, "/projects", "emerald")));
  } else if (before && before.status !== status) {
    await prisma.devActivity.create({ data: { projectId: id, actor, message: `moved to ${STATUS_LABEL[status] ?? status}` } });
  } else if (before && before.progress !== progress) {
    await prisma.devActivity.create({ data: { projectId: id, actor, message: `updated progress to ${progress}%` } });
  }
  revalidatePath("/projects");
}

export async function deleteDevProject(fd: FormData) {
  if (!(await isAdmin())) return;
  const id = s(fd, "id");
  if (id) await prisma.devProject.delete({ where: { id } });
  revalidatePath("/projects");
}

// ---- sub-tasks / checklist ----
async function syncProgressFromTasks(projectId: string) {
  const tasks = await prisma.devTask.findMany({ where: { projectId } });
  if (tasks.length === 0) return;
  const pct = Math.round((tasks.filter((t) => t.done).length / tasks.length) * 100);
  await prisma.devProject.update({ where: { id: projectId }, data: { progress: pct } });
}

export async function addDevTask(fd: FormData) {
  const projectId = s(fd, "projectId");
  const title = s(fd, "title");
  if (!projectId || !title) return;
  const count = await prisma.devTask.count({ where: { projectId } });
  await prisma.devTask.create({ data: { projectId, title, slot: count } });
  await syncProgressFromTasks(projectId);
  revalidatePath("/projects");
}

export async function toggleDevTask(fd: FormData) {
  const id = s(fd, "id");
  if (!id) return;
  const t = await prisma.devTask.findUnique({ where: { id } });
  if (!t) return;
  await prisma.devTask.update({ where: { id }, data: { done: !t.done } });
  await syncProgressFromTasks(t.projectId);
  if (!t.done) await prisma.devActivity.create({ data: { projectId: t.projectId, actor: await actorName(), message: `completed “${t.title}”` } });
  revalidatePath("/projects");
}

export async function deleteDevTask(fd: FormData) {
  const id = s(fd, "id");
  if (!id) return;
  const t = await prisma.devTask.findUnique({ where: { id } });
  if (!t) return;
  await prisma.devTask.delete({ where: { id } });
  await syncProgressFromTasks(t.projectId);
  revalidatePath("/projects");
}

// ---- client share link ----
export async function toggleDevShare(fd: FormData) {
  const id = s(fd, "id");
  if (!id) return;
  const p = await prisma.devProject.findUnique({ where: { id } });
  if (!p) return;
  const shareId = p.shareId ? "" : `s_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
  await prisma.devProject.update({ where: { id }, data: { shareId } });
  revalidatePath("/projects");
}

// ---- Ads performance entry ----
export async function upsertAds(fd: FormData) {
  if (!(await userIn(CLIENT_TEAM))) return;
  const clientId = s(fd, "clientId");
  const platform = s(fd, "platform");
  const month = s(fd, "month") || "2026-08";
  if (!clientId || !platform) throw new Error("Client and platform are required");

  const spend = n(fd, "spend");
  const leads = n(fd, "leads");
  const clicks = n(fd, "clicks");
  const impressions = n(fd, "impressions");
  const conversions = n(fd, "conversions");
  const ctr = impressions ? +((clicks / impressions) * 100).toFixed(2) : 0;
  const cpl = leads ? +(spend / leads).toFixed(0) : 0;

  await prisma.adsPerformance.upsert({
    where: { clientId_month_platform: { clientId, month, platform } },
    update: { spend, leads, clicks, impressions, conversions, ctr, cpl },
    create: { clientId, month, platform, spend, leads, clicks, impressions, conversions, ctr, cpl },
  });

  revalidatePath("/ads");
  revalidatePath(`/clients/${clientId}`);
}

// ---- Shooting & Studio X ----
const STUDIO_MANAGERS = ["STUDIO_HEAD", "SUPER_ADMIN", "SUB_ADMIN"];

async function nextShootCodeLocal() {
  const rows = await prisma.shoot.findMany({ select: { code: true } });
  let max = 0;
  for (const r of rows) { const m = /SHT-(\d+)/.exec(r.code); if (m) max = Math.max(max, parseInt(m[1], 10)); }
  return `SHT-${String(max + 1).padStart(3, "0")}`;
}

// Raj (Studio X Head) / admins create & edit shoots and assign the shooter.
// Videographers (Mallesh) may also ADD a shoot (it defaults to themselves), but
// editing an existing shoot stays with the managers.
export async function saveShoot(fd: FormData) {
  const me = await getCurrentUser();
  const isManager = me ? STUDIO_MANAGERS.includes(me.role) : false;
  const isShooter = me?.role === "VIDEOGRAPHER";
  if (!me || (!isManager && !isShooter)) redirect("/");

  const id = s(fd, "id");
  if (id && !isManager) redirect("/shoots"); // only managers edit existing shoots
  const category = s(fd, "category") === "STUDIO_RENT" ? "STUDIO_RENT" : "WEBROCZ";
  const title = s(fd, "title") || (category === "STUDIO_RENT" ? "Studio X rental" : "WebRocz shoot");
  const clientId = category === "WEBROCZ" ? (s(fd, "clientId") || null) : null;
  // a shooter who adds their own shoot defaults the assignment to themselves
  const assignedToId = s(fd, "assignedToId") || (isShooter ? me.id : null);
  const data = {
    category, title, clientId, assignedToId,
    renterName: s(fd, "renterName"),
    phone: s(fd, "phone"),
    date: s(fd, "date"),
    startTime: s(fd, "startTime"),
    endTime: s(fd, "endTime"),
    locationType: s(fd, "locationType") === "ON_LOCATION" ? "ON_LOCATION" : "IN_HOUSE",
    location: s(fd, "location"),
    rentAmount: n(fd, "rentAmount"), // the rent (Studio X) or the shoot's amount (WebRocz)
    reelCount: Math.max(0, n(fd, "reelCount")),
    paid: category === "STUDIO_RENT" ? fd.get("paid") === "on" : false,
    notes: s(fd, "notes"),
    status: SHOOT_STATUS_OK.includes(s(fd, "status")) ? s(fd, "status") : "SCHEDULED",
  };
  if (!data.date) redirect("/shoots");

  const kind = category === "STUDIO_RENT" ? "Studio X rental" : "WebRocz shoot";
  const when = `${data.date}${data.startTime ? ` ${data.startTime}` : ""}${data.endTime ? `–${data.endTime}` : ""}`;
  const shooterName = assignedToId ? (await prisma.user.findUnique({ where: { id: assignedToId }, select: { name: true } }))?.name ?? "" : "";
  if (id) {
    const before = await prisma.shoot.findUnique({ where: { id }, select: { assignedToId: true, date: true, startTime: true, endTime: true, requestedById: true } });
    await prisma.shoot.update({ where: { id }, data });
    const newShooter = !!assignedToId && assignedToId !== before?.assignedToId;
    const retimed = !!before && (before.date !== data.date || before.startTime !== data.startTime || before.endTime !== data.endTime);
    // the shooter hears about a shoot given to them, or about a new date / time
    if (assignedToId && assignedToId !== me.id && (newShooter || retimed)) {
      await notify(assignedToId, newShooter ? `New shoot assigned: ${title}` : `Shoot time changed: ${title}`, `${kind} · ${when}`, "/shoots", "violet");
    }
    // a shooter who is taken off the shoot is told too
    if (before?.assignedToId && before.assignedToId !== assignedToId && before.assignedToId !== me.id) {
      await notify(before.assignedToId, `Shoot reassigned: ${title}`, `${kind} · ${when} — no longer assigned to you`, "/shoots", "amber");
    }
    // the account manager who asked for it sees it has been scheduled
    if (before?.requestedById && before.requestedById !== me.id && (newShooter || retimed)) {
      await notify(before.requestedById, `Shoot scheduled: ${title}`, `${when}${shooterName ? ` · Shooter: ${shooterName}` : ""}`, "/", "emerald");
    }
  } else {
    await prisma.shoot.create({ data: { ...data, code: await nextShootCodeLocal() } });
    if (assignedToId && assignedToId !== me.id) {
      await notify(assignedToId, `New shoot assigned: ${title}`, `${kind} · ${when}`, "/shoots", "violet");
    }
  }
  revalidatePath("/shoots"); revalidatePath("/");
  redirect("/shoots");
}

const SHOOT_STATUS_OK = ["SCHEDULED", "IN_PROGRESS", "COMPLETED", "CANCELLED"];

// Shooter (Mallesh) or managers update a shoot's status from the board.
export async function setShootStatus(fd: FormData) {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  const id = s(fd, "id");
  const status = SHOOT_STATUS_OK.includes(s(fd, "status")) ? s(fd, "status") : "SCHEDULED";
  const shoot = await prisma.shoot.findUnique({ where: { id } });
  if (!shoot) redirect("/shoots");
  // the assigned shooter or a studio manager may change status
  if (!STUDIO_MANAGERS.includes(me.role) && shoot.assignedToId !== me.id) redirect("/shoots");
  await prisma.shoot.update({ where: { id }, data: { status } });
  if (status !== shoot.status) {
    const label = status.replace("_", " ").toLowerCase();
    // the account manager who asked for the shoot
    if (shoot.requestedById && shoot.requestedById !== me.id && (status === "COMPLETED" || status === "CANCELLED" || status === "IN_PROGRESS")) {
      await notify(shoot.requestedById, `Shoot ${label}: ${shoot.title}`, `${shoot.date} · updated by ${me.name}`, "/", status === "CANCELLED" ? "rose" : "emerald");
    }
    // Studio X head(s), when the shooter updates it
    if (!STUDIO_MANAGERS.includes(me.role)) {
      const heads = await prisma.user.findMany({ where: { active: true, role: "STUDIO_HEAD" }, select: { id: true } });
      for (const h of heads) await notify(h.id, `Shoot ${label}: ${shoot.title}`, `${shoot.date} · ${me.name}`, "/shoots", "violet");
    }
  }
  revalidatePath("/shoots"); revalidatePath("/");
  redirect("/shoots");
}

export async function toggleShootPaid(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !STUDIO_MANAGERS.includes(me.role)) redirect("/");
  const id = s(fd, "id");
  const shoot = await prisma.shoot.findUnique({ where: { id } });
  if (shoot) await prisma.shoot.update({ where: { id }, data: { paid: !shoot.paid } });
  revalidatePath("/shoots");
  redirect("/shoots");
}

export async function deleteShoot(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !STUDIO_MANAGERS.includes(me.role)) redirect("/");
  const id = s(fd, "id");
  await prisma.shoot.delete({ where: { id } }).catch(() => {});
  revalidatePath("/shoots");
  redirect("/shoots");
}

// ---- Shoot workflow: AM requests, footage hand-off ----
const SHOOT_REQUESTERS = ["ACCOUNT_MANAGER", "DM_EXEC", "AM_HEAD", "SUPER_ADMIN", "SUB_ADMIN"];

// An Account Manager requests a WebRocz client shoot — it lands unassigned on the
// Studio X board for Raj to schedule & assign, and notifies the studio head(s).
export async function requestShoot(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !SHOOT_REQUESTERS.includes(me.role)) redirect("/");
  const date = s(fd, "date");
  const from = s(fd, "from") || "/";
  if (!date) redirect(from);
  const clientId = s(fd, "clientId") || null;
  const title = s(fd, "title") || "Client shoot request";
  const created = await prisma.shoot.create({
    data: {
      code: await nextShootCodeLocal(), category: "WEBROCZ", title, clientId,
      date, startTime: s(fd, "startTime"), endTime: s(fd, "endTime"),
      locationType: s(fd, "locationType") === "IN_HOUSE" ? "IN_HOUSE" : "ON_LOCATION",
      location: s(fd, "location"), notes: s(fd, "notes"),
      requestedById: me.id, status: "SCHEDULED", assignedToId: null,
    },
  });
  const heads = await prisma.user.findMany({ where: { active: true, role: "STUDIO_HEAD" }, select: { id: true } });
  const client = clientId ? await prisma.client.findUnique({ where: { id: clientId }, select: { name: true } }) : null;
  // Is something already booked at that date and time? (the form warns before sending; this
  // also tells Studio X and leaves a notification for the account manager)
  const { timesOverlap, timeRange } = await import("@/lib/shoot-overlap");
  const sameDay = await prisma.shoot.findMany({ where: { date, status: { not: "CANCELLED" }, id: { not: created.id } }, select: { code: true, title: true, startTime: true, endTime: true } });
  const clash = sameDay.filter((x) => timesOverlap(s(fd, "startTime"), s(fd, "endTime"), x.startTime, x.endTime));
  const clashText = clash.map((x) => `${x.code} ${timeRange(x.startTime, x.endTime)}`).join(", ");
  for (const h of heads) await notify(h.id, `New shoot request: ${title}`, `From ${me.name}${client ? ` · ${client.name}` : ""} · ${date}${clash.length ? ` · ⚠ clashes with ${clashText}` : ""}`, "/shoots", clash.length ? "amber" : "violet");
  if (clash.length) await notify(me.id, `Already booked at that time: ${title}`, `${date} ${timeRange(s(fd, "startTime"), s(fd, "endTime"))} clashes with ${clashText}. Studio X will confirm or suggest another time.`, "/", "amber");
  revalidatePath("/shoots"); revalidatePath("/");
  // Admins land on the Studio X board; account managers come back to their own dashboard,
  // where "My shoot requests" shows the new request and its status.
  redirect(from !== "/" ? from : STUDIO_MANAGERS.includes(me.role) ? "/shoots" : "/?shoot=requested");
}

// Shooter or manager saves the raw-footage link for a shoot.
export async function saveShootFootage(fd: FormData) {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  const id = s(fd, "id");
  const shoot = await prisma.shoot.findUnique({ where: { id } });
  if (!shoot) redirect("/shoots");
  if (!STUDIO_MANAGERS.includes(me.role) && shoot.assignedToId !== me.id) redirect("/shoots");
  await prisma.shoot.update({ where: { id }, data: { footageLink: s(fd, "footageLink") } });
  revalidatePath("/shoots");
  redirect("/shoots");
}

// Hand the shot footage to a video editor — creates a VIDEO task on their board.
export async function handOffToEditor(fd: FormData) {
  const me = await getCurrentUser();
  if (!me || !(STUDIO_MANAGERS.includes(me.role) || me.role === "VIDEOGRAPHER")) redirect("/");
  const id = s(fd, "id");
  const editorId = s(fd, "editorId");
  const shoot = await prisma.shoot.findUnique({ where: { id }, include: { client: true } });
  if (!shoot || !editorId) redirect("/shoots");
  const editor = await prisma.user.findUnique({ where: { id: editorId } });
  if (!editor || editor.role !== "EDITOR") redirect("/shoots");
  const footage = s(fd, "footageLink") || shoot.footageLink || "";
  const count = await prisma.creativeTask.count({ where: { assignedToId: editorId, kind: "VIDEO" } });
  await prisma.creativeTask.create({
    data: {
      kind: "VIDEO", code: `VID-${String(count + 1).padStart(3, "0")}`,
      title: `Edit: ${shoot.title}`, clientId: shoot.clientId, assignedToId: editorId, assignedById: me.id,
      type: s(fd, "videoType") || "Reel", priority: ["HIGH", "MEDIUM", "LOW"].includes(s(fd, "priority")) ? s(fd, "priority") : "MEDIUM", status: "PENDING", source: "ADDITIONAL",
      assignedDate: new Date().toISOString().slice(0, 10), dueDate: s(fd, "dueDate"),
      brief: `Footage from shoot ${shoot.code}${shoot.client ? ` · ${shoot.client.name}` : ""}.${s(fd, "note") ? ` ${s(fd, "note")}` : ""}`,
      rawLink: footage,
    },
  });
  await prisma.shoot.update({ where: { id }, data: { handedOff: true, footageLink: footage } });
  await notify(editorId, `Footage to edit: ${shoot.title}`, `From ${me.name} · shoot ${shoot.code}`, "/videos", "violet");
  revalidatePath("/shoots");
  revalidatePath("/videos");
  redirect("/shoots");
}
