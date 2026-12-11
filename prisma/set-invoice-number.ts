// Gives ONE invoice a different (free) number — e.g. a re-made invoice back to the number of the one
// that was deleted by mistake. Only that invoice's number changes; nothing else, nothing is deleted.
//
//   npx tsx prisma/set-invoice-number.ts 'from=2026-27/214' 'to=2026-27/203'            (preview only)
//   npx tsx prisma/set-invoice-number.ts 'from=2026-27/214' 'to=2026-27/203' --apply    (change it)
//
// • Refuses if the new number is already used by another invoice.
// • The old number is written to a file in /tmp, so it can be put back with from/to swapped.
// Same Prisma + SQLite adapter as the app.
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  const from = args.get("from") ?? "";
  const to = args.get("to") ?? "";
  if (!from || !to) { console.log("Give both numbers: 'from=2026-27/214' 'to=2026-27/203'. Nothing was changed.\nSETNUMBER_DONE"); return; }
  const inv = await prisma.salesInvoice.findUnique({ where: { number: from }, select: { id: true, number: true, billTo: true, issueDate: true, total: true, company: true } });
  if (!inv) { console.log(`No invoice ${from}. Nothing was changed.\nSETNUMBER_DONE`); return; }
  const taken = await prisma.salesInvoice.findUnique({ where: { number: to }, select: { billTo: true } });
  if (taken) { console.log(`${to} is already used by ${taken.billTo}. Nothing was changed.\nSETNUMBER_DONE`); return; }

  console.log(`Invoice ${inv.number} · ${inv.billTo} · invoice date ${inv.issueDate} · total ${inr(inv.total)} · ${inv.company}`);
  console.log(`  will become  ${to}`);
  if (!APPLY) { console.log("\nNothing was changed. To change it, run the same command with  --apply  at the end.\nSETNUMBER_DONE"); return; }

  const backup = join(tmpdir(), `wr-set-invoice-number-${Date.now()}.json`);
  writeFileSync(backup, JSON.stringify({ id: inv.id, oldNumber: inv.number, newNumber: to, billTo: inv.billTo }, null, 2));
  await prisma.salesInvoice.update({ where: { id: inv.id }, data: { number: to } });
  console.log(`\nDone — ${inv.billTo}: ${from} → ${to}. The old number is kept in ${backup}`);
  console.log("SETNUMBER_DONE");
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
