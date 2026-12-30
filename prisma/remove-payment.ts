// Removes ONE wrong entry from an invoice's Payment history.
// Step 1 — preview (nothing is changed). Lists the invoice and every payment entry with its id:
//
//   npx tsx prisma/remove-payment.ts 'invoice=NG/2026-27/067'
//
// Step 2 — delete one entry by its id (shown in the preview):
//
//   npx tsx prisma/remove-payment.ts 'invoice=NG/2026-27/067' 'id=<entry id>' --apply
//       (or 'amount=-25000' instead of the id, when only one entry has that amount)
//       deletes the entry only; the invoice's "Received" amount stays as it is now.
//   npx tsx prisma/remove-payment.ts 'invoice=NG/2026-27/067' 'id=<entry id>' --apply --undo
//       deletes the entry AND undoes its effect on "Received" (a ₹-25,000 entry adds ₹25,000 back).
//
// Only that one payment entry is deleted — the invoice and the other entries stay.
// With --apply a full copy of the database is saved first (prisma/dev.db.backup-before-payment-…).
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
const UNDO = process.argv.includes("--undo");
const inr = (v: number) => `₹${v.toLocaleString("en-IN")}`;
const statusFor = (received: number, total: number) => (total > 0 && received >= total ? "Fully Received" : received > 0 ? "Partially Received" : "Pending");

async function main() {
  const number = (args.get("invoice") ?? "").trim();
  if (!number) { console.log("Give the invoice number: 'invoice=NG/2026-27/067'. Nothing was changed.\nPAY_DONE"); return; }
  const inv = await prisma.salesInvoice.findUnique({ where: { number }, include: { payments: { orderBy: { createdAt: "asc" } } } });
  if (!inv) { console.log(`No invoice numbered "${number}". Nothing was changed.\nPAY_DONE`); return; }
  const sum = inv.payments.reduce((a, p) => a + p.amount, 0);
  console.log(`Invoice ${inv.number} · ${inv.billTo} · date ${inv.issueDate}`);
  console.log(`  Total ${inr(inv.total)} · Received ${inr(inv.received)} · ${inv.paymentStatus}`);
  console.log(`  ${inv.payments.length} payment entr${inv.payments.length === 1 ? "y" : "ies"} (they add up to ${inr(sum)}):`);
  for (const p of inv.payments) console.log(`  - id=${p.id} · ${p.date} · ${inr(p.amount)} · ${p.mode}${p.ref ? ` · ref ${p.ref}` : ""} · "${p.note}" · by ${p.by}${p.receiptNo ? ` · receipt ${p.receiptNo}` : ""} · entered ${p.createdAt.toISOString().slice(0, 16).replace("T", " ")}`);
  // Pick the entry by its id, or by its exact amount (e.g. 'amount=-25000') when only ONE entry has that amount.
  const id = (args.get("id") ?? "").trim();
  const amt = (args.get("amount") ?? "").replace(/[,\s₹]/g, "");
  if (!id && !amt) { console.log("\nPreview only — nothing was changed.\nPAY_DONE"); return; }
  const picked = id ? inv.payments.filter((x) => x.id === id) : inv.payments.filter((x) => String(x.amount) === amt);
  if (picked.length !== 1) { console.log(`\n${picked.length === 0 ? "No entry matches" : `${picked.length} entries match`} ${id ? `id=${id}` : `amount=${amt}`} — nothing was changed. Use the id shown above.\nPAY_DONE`); return; }
  const p = picked[0];
  const newReceived = UNDO ? Math.max(0, Math.min(inv.total, inv.received - p.amount)) : inv.received;
  const newStatus = UNDO ? statusFor(newReceived, inv.total) : inv.paymentStatus;
  console.log(`\nWill delete: ${p.date} · ${inr(p.amount)} · "${p.note}" · by ${p.by}`);
  console.log(UNDO ? `Received will change ${inr(inv.received)} → ${inr(newReceived)} (${newStatus}).` : `Received stays ${inr(inv.received)} (${inv.paymentStatus}).`);
  if (!APPLY) { console.log("Preview only — nothing was changed. Add --apply to do it.\nPAY_DONE"); return; }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const backup = join(dirname(DB), `dev.db.backup-before-payment-${stamp}`);
  await prisma.$executeRawUnsafe(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  console.log(`Backup saved: ${backup}`);
  await prisma.$transaction([
    prisma.payment.delete({ where: { id: p.id } }),
    ...(UNDO ? [prisma.salesInvoice.update({ where: { id: inv.id }, data: { received: newReceived, paymentStatus: newStatus } })] : []),
  ]);
  console.log(`Deleted the entry.${UNDO ? ` Received is now ${inr(newReceived)}.` : ""}\nPAY_DONE`);
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
