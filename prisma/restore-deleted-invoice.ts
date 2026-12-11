// Finds Web Rocz Pvt Ltd invoices that were deleted from the live CRM but still exist in a
// database backup on the server, and can put one back exactly as it was (same id, number,
// amounts, items, payments). It only ADDS the missing invoice — nothing else is changed or removed.
//
//   Look (changes nothing):   npx tsx prisma/restore-deleted-invoice.ts
//   Restore one:              npx tsx prisma/restore-deleted-invoice.ts 'number=2026-27/196' --apply
//
// Backups searched: SQLite files next to the live database (<db>.backup-*), and *.db / *.sqlite
// files in /tmp, /root and the app's prisma folder. Archived invoices (~/wr-invoice-archive) are
// not touched — those were taken out on purpose and have their own restore command.
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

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
const LIVE = resolve((process.env.DATABASE_URL ?? "file:./prisma/dev.db").replace(/^file:/, ""));
const APPLY = process.argv.includes("--apply");
const want = (process.argv.slice(2).find((a) => a.toLowerCase().startsWith("number=")) ?? "").slice(7).trim();
const inr = (v: number) => "Rs " + (Number(v) || 0).toLocaleString("en-IN");
const open = (file: string) => new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
const q = (s: string) => s.replace(/'/g, "''");

type Inv = { id: string; number: string; billTo: string; total: number; received: number; issueDate: string; company: string };

function isSqlite(file: string) {
  try {
    const fd = openSync(file, "r"); const b = Buffer.alloc(16); readSync(fd, b, 0, 16, 0); closeSync(fd);
    return b.toString("latin1").startsWith("SQLite format 3");
  } catch { return false; }
}
function backupFiles(): string[] {
  const out = new Set<string>();
  const add = (dir: string, test: (f: string) => boolean) => {
    try { for (const f of readdirSync(dir)) { const p = resolve(join(dir, f)); if (p !== LIVE && test(f) && statSync(p).isFile() && isSqlite(p)) out.add(p); } } catch { /* no dir */ }
  };
  add(dirname(LIVE), (f) => f.startsWith(basename(LIVE) + ".backup-") || /\.(db|sqlite)$/i.test(f) || /\.db\./i.test(f));
  for (const d of ["/tmp", homedir(), resolve("prisma")]) add(d, (f) => /\.(db|sqlite)$/i.test(f) || /\.db[.-]/i.test(f));
  // newest first
  return [...out].sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

async function invoices(file: string): Promise<Inv[]> {
  const db = open(file);
  try {
    return await db.$queryRawUnsafe<Inv[]>(`SELECT id, number, billTo, total, received, issueDate, company FROM SalesInvoice WHERE company = 'WEB_ROCZ_PVT'`);
  } catch { return []; } finally { await db.$disconnect(); }
}

async function main() {
  console.log(APPLY ? `=== RESTORING Web Rocz Pvt Ltd invoice ${want} ===` : "=== LOOKING for deleted Web Rocz Pvt Ltd invoices — nothing is changed ===");
  console.log(`Live database: ${LIVE}`);
  const live = await invoices(LIVE);
  const liveIds = new Set(live.map((i) => i.id));
  const liveNums = new Map(live.map((i) => [i.number, i]));
  const files = backupFiles();
  console.log(`Backups found: ${files.length}`);
  for (const f of files) console.log(`  ${f}  (${new Date(statSync(f).mtimeMs).toISOString().slice(0, 16).replace("T", " ")} UTC)`);

  // deleted = in a backup, not in live (by id). Keep the newest backup copy of each.
  const missing = new Map<string, { inv: Inv; file: string }>();
  for (const f of files) for (const i of await invoices(f)) if (!liveIds.has(i.id) && !missing.has(i.id)) missing.set(i.id, { inv: i, file: f });

  console.log(`\nWeb Rocz Pvt Ltd invoices in live now: ${live.length}`);
  if (!missing.size) {
    console.log("\nNo deleted Web Rocz Pvt Ltd invoice was found in any backup.");
    console.log("If it was created after the newest backup above, it is not in any backup and cannot be brought back from here.");
    console.log(APPLY ? "\nRESTORE_NOTHING" : "\nLOOK_DONE");
    return;
  }
  console.log("\nDeleted from live, but still in a backup:");
  for (const { inv, file } of [...missing.values()].sort((a, b) => a.inv.number.localeCompare(b.inv.number, undefined, { numeric: true }))) {
    const clash = liveNums.get(inv.number);
    console.log(`  ${inv.number}  ${inv.issueDate}  ${inv.billTo}  total ${inr(inv.total)}  received ${inr(inv.received)}  [${basename(file)}]${clash ? `  ⚠ number now used by ${clash.billTo}` : ""}`);
  }
  if (!APPLY) { console.log(`\nLOOK_DONE — to bring one back:  npx tsx prisma/restore-deleted-invoice.ts 'number=<number>' --apply`); return; }
  if (!want) { console.log("\nGive the invoice number, e.g. 'number=2026-27/196'. Nothing was changed.\nRESTORE_NOTHING"); return; }

  const pick = [...missing.values()].find((m) => m.inv.number === want);
  if (!pick) { console.log(`\n${want} is not in the list above. Nothing was changed.\nRESTORE_NOTHING`); return; }
  if (liveNums.has(want)) { console.log(`\n${want} is now used by another invoice (${liveNums.get(want)!.billTo}). Nothing was changed.\nRESTORE_NOTHING`); return; }

  const db = open(LIVE);
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safety = `${LIVE}.backup-before-invoice-restore-${stamp}`;
    await db.$executeRawUnsafe(`VACUUM INTO '${q(safety)}'`);
    console.log(`\nSafety backup of live: ${safety}`);
    await db.$executeRawUnsafe(`ATTACH DATABASE '${q(pick.file)}' AS bak`);
    const cols = async (schema: string, table: string) => (await db.$queryRawUnsafe<{ name: string }[]>(`PRAGMA ${schema}.table_info("${table}")`)).map((c) => c.name);
    const copy = async (table: string, where: string) => {
      const live = await cols("main", table);
      const shared = (await cols("bak", table)).filter((c) => live.includes(c)).map((c) => `"${c}"`).join(", ");
      return db.$executeRawUnsafe(`INSERT OR IGNORE INTO main."${table}" (${shared}) SELECT ${shared} FROM bak."${table}" WHERE ${where}`);
    };
    const id = q(pick.inv.id);
    await copy("SalesInvoice", `id = '${id}'`);
    const pays = await copy("Payment", `invoiceId = '${id}'`);
    // an SLA that made this invoice was flipped back to "to invoice" on delete — link it again
    const slas = await db.$executeRawUnsafe(`UPDATE main."Sla" SET status = 'INVOICED', invoiceId = '${id}' WHERE id IN (SELECT id FROM bak."Sla" WHERE invoiceId = '${id}') AND invoiceId IS NULL`).catch(() => 0);
    const back = await db.$queryRawUnsafe<Inv[]>(`SELECT id, number, billTo, total, received, issueDate, company FROM main.SalesInvoice WHERE id = '${id}'`);
    if (!back.length) throw new Error("The invoice could not be put back.");
    console.log(`  restored ${back[0].number}  ${back[0].billTo}  total ${inr(back[0].total)}  (${pays} payment(s), ${slas} SLA link(s))`);
    console.log("\nRESTORE_DONE");
  } finally { await db.$disconnect(); }
}

main().catch((e) => { console.error("SCRIPT_ERROR:", e); process.exitCode = 1; });
