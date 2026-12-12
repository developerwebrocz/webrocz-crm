// Removes demo / test clients by name (e.g. the "Yuvatarang" clients added for a demo).
// Preview first — it lists every matching client and everything linked to it; nothing is changed:
//
//   npx tsx prisma/remove-demo-client.ts 'name=yuva'             (preview only)
//   npx tsx prisma/remove-demo-client.ts 'name=yuva' --apply     (delete them)
//   npx tsx prisma/remove-demo-client.ts 'name=yuva' 'codes=CLI-1104,CLI-1105' --apply   (only these of them)
//
// With --apply a full copy of the database is saved first (prisma/dev.db.backup-before-demo-client-…),
// then each matching client is deleted together with what belongs only to it: its invoices and their
// payments, SLAs, tasks, work updates, SEO / ads / social entries, website projects, change requests.
// A sales lead that was onboarded into the client is kept (only its link to the client is cleared).
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

(function loadEnv() {
  for (const p of [".env", "prisma/../.env"]) {
    try {
      for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
        if (!m) continue;
        let val = m[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
        if (process.env[m[1]] === undefined) process.env[m[1]] = val;
      }
      break;
    } catch { /* try next path */ }
  }
})();
const DB = (process.env.DATABASE_URL ?? "file:./prisma/dev.db").replace(/^file:/, "");
const prisma = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${DB}` }) });

const args = new Map(process.argv.slice(2).filter((a) => a.includes("=")).map((a) => { const i = a.indexOf("="); return [a.slice(0, i).trim().toLowerCase(), a.slice(i + 1).trim()] as const; }));
const APPLY = process.argv.includes("--apply");
const inr = (v: number) => "Rs " + (Number(v) || 0).toLocaleString("en-IN");

async function main() {
  const name = (args.get("name") ?? "").trim();
  if (name.length < 3) { console.log("Give part of the client name (3+ letters): 'name=yuva'. Nothing was changed.\nDEMO_CLIENT_DONE"); return; }
  const needle = name.toLowerCase();
  const all = await prisma.client.findMany({ select: { id: true, code: true, name: true, createdAt: true } });
  const codes = (args.get("codes") ?? "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
  const hits = all.filter((c) => c.name.toLowerCase().includes(needle) && (!codes.length || codes.includes(c.code.toUpperCase())));
  if (!hits.length) { console.log(`No client with "${name}" in its name. Nothing was changed.\nDEMO_CLIENT_DONE`); return; }

  console.log(`${hits.length} client${hits.length === 1 ? "" : "s"} with "${name}" in the name:\n`);
  for (const c of hits) {
    const id = c.id;
    const [inv, sla, tasks, upd, proj, leads] = await Promise.all([
      prisma.salesInvoice.findMany({ where: { clientId: id }, select: { number: true, total: true, received: true, company: true, _count: { select: { payments: true } } } }),
      prisma.sla.count({ where: { clientId: id } }),
      prisma.task.count({ where: { clientId: id } }),
      prisma.workUpdate.count({ where: { clientId: id } }),
      prisma.devProject.count({ where: { clientId: id } }),
      prisma.lead.findMany({ where: { clientId: id }, select: { code: true, name: true } }),
    ]);
    console.log(`• ${c.name}  (${c.code}, added ${c.createdAt.toISOString().slice(0, 10)})`);
    console.log(`    invoices: ${inv.length}${inv.length ? " → " + inv.map((i) => `${i.number} ${inr(i.total)} (received ${inr(i.received)}, ${i._count.payments} payment entries)`).join("; ") : ""}`);
    console.log(`    SLAs: ${sla} · tasks: ${tasks} · work updates: ${upd} · website projects: ${proj}`);
    if (leads.length) console.log(`    sales leads linked (kept, link cleared): ${leads.map((l) => `${l.code} ${l.name}`).join(", ")}`);
  }

  if (!APPLY) {
    console.log(`\nPREVIEW only — nothing was changed. If ALL of the clients above are demo clients, run the same command with --apply at the end.\nDEMO_CLIENT_DONE`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const backup = join(dirname(DB), `dev.db.backup-before-demo-client-${stamp}`);
  await prisma.$executeRawUnsafe(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  console.log(`\nBackup saved: ${backup}`);

  const ids = hits.map((c) => c.id);
  // the SLA's invoice link and these "set null" links would otherwise be left pointing at nothing
  await prisma.lead.updateMany({ where: { clientId: { in: ids } }, data: { clientId: null } });
  await prisma.devProject.deleteMany({ where: { clientId: { in: ids } } });
  await prisma.sla.deleteMany({ where: { clientId: { in: ids } } });
  await prisma.task.deleteMany({ where: { clientId: { in: ids } } });
  await prisma.workUpdate.deleteMany({ where: { clientId: { in: ids } } });
  await prisma.salesInvoice.deleteMany({ where: { clientId: { in: ids } } }); // payments go with them
  const del = await prisma.client.deleteMany({ where: { id: { in: ids } } }); // the rest goes with the client
  console.log(`Deleted ${del.count} client${del.count === 1 ? "" : "s"}: ${hits.map((c) => c.name).join(", ")}`);
  console.log("DEMO_CLIENT_DONE");
}

main().catch((e) => { console.error("ERROR:", e instanceof Error ? e.message : e); console.log("Nothing more was changed.\nDEMO_CLIENT_DONE"); process.exitCode = 1; }).finally(() => prisma.$disconnect());
