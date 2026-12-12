// Checks that the CRM's Gmail mailbox (GMAIL_USER / GMAIL_APP_PASSWORD in .env) accepts the login.
// Sends nothing and never prints the password:
//
//   ssh root@<server> "cd /var/www/webrocz && node scripts/check-mailbox.mjs"
//
// Prints LOGIN_OK when Gmail accepts it, LOGIN_FAIL with the reason when it does not.
import { readFileSync } from "node:fs";
import nodemailer from "nodemailer";

const env = {};
try {
  for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m) env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
} catch { console.log("No .env file found here.\nLOGIN_FAIL"); process.exit(1); }

const user = env.GMAIL_USER || "", pass = (env.GMAIL_APP_PASSWORD || "").replace(/\s/g, "");
console.log(`Mailbox: ${user || "(not set)"} · app password: ${pass ? pass.length + " letters" : "(not set)"}`);
if (!user || !pass) { console.log("LOGIN_FAIL"); process.exit(1); }
try {
  await nodemailer.createTransport({ service: "gmail", auth: { user, pass } }).verify();
  console.log("Gmail accepted the login — invite emails will go out.\nLOGIN_OK");
} catch (e) {
  console.log(`Gmail refused: ${String(e?.message ?? e).slice(0, 200)}\nLOGIN_FAIL`);
}
