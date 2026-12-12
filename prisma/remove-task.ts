// Removes a team task (Tasks / My Tasks) by its title — e.g. a test task added for a demo.
// Preview first — it lists every matching task; nothing is changed:
//
//   npx tsx prisma/remove-task.ts 'title=yutrang'            (preview only)
//   npx tsx prisma/remove-task.ts 'title=yutrang' --apply    (delete the matching tasks)
//
// Only the task itself is deleted (the client, the people and everything else stay).
// With --apply a full copy of the database is saved first (prisma/dev.db.backup-before-task-…).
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

async function main() {
  const title = (args.get("title") ?? "").trim();
  if (title.length < 3) { console.log("Give the task title (3+ letters): 'title=yutrang'. Nothing was changed.\nTASK_DONE"); return; }
  const all = await prisma.task.findMany({ include: { assignedBy: true, assignedTo: true, client: true }, orderBy: { createdAt: "asc" } });
  const hits = all.filter((t) => t.title.toLowerCase().includes(title.toLowerCase()));
  if (hits.length === 0) { console.log(`No task title contains "${title}". Nothing was changed.\nTASK_DONE`); return; }
  console.log(`${hits.length} task(s) match "${title}":`);
  for (const t of hits) console.log(`  - "${t.title}" · from ${t.assignedBy.name} → ${t.assignedTo.name} · ${t.client?.name ?? "no client"} · ${t.priority} · ${t.status} · added ${t.createdAt.toISOString().slice(0, 10)}`);
  if (!APPLY) { console.log("\nPreview only — nothing was changed. Add --apply to delete these.\nTASK_DONE"); return; }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const backup = join(dirname(DB), `dev.db.backup-before-task-${stamp}`);
  await prisma.$executeRawUnsafe(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  console.log(`\nBackup saved: ${backup}`);
  const r = await prisma.task.deleteMany({ where: { id: { in: hits.map((t) => t.id) } } });
  console.log(`Deleted ${r.count} task(s).\nTASK_DONE`);
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
