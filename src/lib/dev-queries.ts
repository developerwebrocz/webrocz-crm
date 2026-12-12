import { prisma } from "./prisma";
import { todayIST } from "./india-date";
import { isLiveStatus, LIVE_STATUSES, daysBetween } from "./dev-work";

type Me = { id: string; role: string };

// Change Requests page: the Dev Head / admins see every request, a developer only theirs.
export async function getChangeRequests(me: Me) {
  const mine = me.role === "WEB_DEV";
  const [rows, devs] = await Promise.all([
    prisma.webChangeRequest.findMany({
      where: mine ? { assignedToId: me.id } : {},
      include: { client: { select: { id: true, name: true, code: true } }, requestedBy: { select: { name: true } }, assignedTo: { select: { name: true } } },
      orderBy: [{ createdAt: "desc" }],
      take: 300,
    }),
    prisma.user.findMany({ where: { role: { in: ["WEB_DEV", "DEV_HEAD"] }, active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const today = todayIST();
  const list = rows.map((r) => ({
    id: r.id, title: r.title, details: r.details, status: r.status, dueDate: r.dueDate, doneAt: r.doneAt, fileUrl: r.fileUrl, fileName: r.fileName,
    client: r.client.name, clientId: r.client.id, clientCode: r.client.code,
    requestedBy: r.requestedBy?.name ?? "—", assignedToId: r.assignedToId, assignedTo: r.assignedTo?.name ?? "",
    raised: r.createdAt.toISOString().slice(0, 10),
    overdue: r.status !== "DONE" && !!r.dueDate && r.dueDate < today,
  }));
  const open = list.filter((r) => r.status !== "DONE");
  return {
    list, devs,
    stats: { open: open.length, unassigned: open.filter((r) => !r.assignedToId).length, overdue: open.filter((r) => r.overdue).length, doneMonth: list.filter((r) => r.doneAt.startsWith(today.slice(0, 7))).length },
  };
}

// one client's requests (client page)
export async function getClientChangeRequests(clientId: string) {
  const rows = await prisma.webChangeRequest.findMany({
    where: { clientId }, include: { requestedBy: { select: { name: true } }, assignedTo: { select: { name: true } } },
    orderBy: { createdAt: "desc" }, take: 30,
  });
  return rows.map((r) => ({ id: r.id, title: r.title, details: r.details, status: r.status, dueDate: r.dueDate, doneAt: r.doneAt, fileUrl: r.fileUrl, fileName: r.fileName, requestedBy: r.requestedBy?.name ?? "—", assignedTo: r.assignedTo?.name ?? "", raised: r.createdAt.toISOString().slice(0, 10) }));
}

// Websites page: every client with website details, expiry countdown and this month's AMC checks.
export async function getWebsites(month: string) {
  const [clients, checks] = await Promise.all([
    prisma.client.findMany({
      select: { id: true, name: true, code: true, status: true, website: true, websiteName: true, websiteDomain: true, websitePlatform: true, websiteHosting: true, websiteExpiryDate: true, amc: true, devProjects: { select: { liveUrl: true, platform: true }, take: 1, orderBy: { updatedAt: "desc" } } },
      orderBy: { name: "asc" },
    }),
    prisma.amcCheck.findMany({ where: { month } }),
  ]);
  const byClient = new Map(checks.map((c) => [c.clientId, c]));
  const today = todayIST();
  const all = clients.map((c) => {
    const exp = c.websiteExpiryDate;
    const daysLeft = /^\d{4}-\d{2}-\d{2}$/.test(exp) ? (exp >= today ? daysBetween(today, exp) : -daysBetween(exp, today)) : null;
    const chk = byClient.get(c.id);
    return {
      id: c.id, name: c.name, code: c.code, status: c.status,
      websiteName: c.websiteName || c.website || c.devProjects[0]?.liveUrl || "",
      websiteDomain: c.websiteDomain, websitePlatform: c.websitePlatform || "", websiteHosting: c.websiteHosting,
      websiteExpiryDate: exp, daysLeft, amc: c.amc,
      check: { updates: !!chk?.updates, backup: !!chk?.backup, security: !!chk?.security, by: chk?.by ?? "" },
    };
  });
  // a client is on the list once it has any website detail (or is on AMC)
  const sites = all.filter((c) => c.websiteName || c.websiteDomain || c.websiteExpiryDate || c.amc);
  const others = all.filter((c) => !sites.includes(c)).map((c) => ({ id: c.id, name: c.name, code: c.code }));
  const expiring = sites.filter((c) => c.daysLeft !== null && c.daysLeft <= 30).sort((a, b) => (a.daysLeft ?? 0) - (b.daysLeft ?? 0));
  const amc = sites.filter((c) => c.amc);
  return { sites, others, expiring, amc, amcDone: amc.filter((c) => c.check.updates && c.check.backup && c.check.security).length };
}

// Monthly dev report: projects that went live in the month, on time vs late, delivered per developer.
export async function getDevReport(month: string) {
  const [projects, devs, changes] = await Promise.all([
    prisma.devProject.findMany({ where: { status: { in: LIVE_STATUSES }, liveAt: { startsWith: month } }, include: { client: { select: { name: true } }, assignedTo: { select: { id: true, name: true } } }, orderBy: { liveAt: "asc" } }),
    prisma.user.findMany({ where: { role: { in: ["WEB_DEV", "DEV_HEAD"] }, active: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.webChangeRequest.findMany({ where: { status: "DONE", doneAt: { startsWith: month } }, select: { assignedToId: true } }),
  ]);
  const rows = projects.filter((p) => isLiveStatus(p.status)).map((p) => {
    const late = !!p.dueDate && p.liveAt > p.dueDate;
    return { id: p.id, name: p.name, client: p.client?.name ?? "Internal", dev: p.assignedTo?.name ?? "Unassigned", devId: p.assignedTo?.id ?? "", dueDate: p.dueDate, liveAt: p.liveAt, late, lateBy: late ? daysBetween(p.dueDate, p.liveAt) : 0 };
  });
  const perDev = devs.map((d) => {
    const mine = rows.filter((r) => r.devId === d.id);
    return { id: d.id, name: d.name, delivered: mine.length, onTime: mine.filter((r) => !r.late).length, late: mine.filter((r) => r.late).length, changes: changes.filter((c) => c.assignedToId === d.id).length };
  });
  return { rows, perDev, total: rows.length, onTime: rows.filter((r) => !r.late).length, late: rows.filter((r) => r.late).length, changesDone: changes.length };
}
