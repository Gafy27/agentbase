// Restores one day's backup into a user's object (P6.3). The Worker reads the backup from R2 and writes it into the object, so the
// data never passes through this script. This script only asks, and only after the operator types the user id. See
// RESTORE_RUNBOOK.md for when to run it.
//
//   AGENTBASE_URL=https://<worker-origin> AGENTBASE_OPERATOR_KEY=<key> node scripts/restore.ts <user_id> <YYYY-MM-DD>
//
// Runs on Node 22.6+ with type stripping, so it needs no build step.
import { argv, env, exit, stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { z } from "zod";

const args = z.tuple([z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), z.iso.date()]).safeParse(argv.slice(2));
const settings = z.object({ AGENTBASE_URL: z.url(), AGENTBASE_OPERATOR_KEY: z.string().min(32) }).safeParse(env);
if (!args.success || !settings.success) {
  // Names the variables and never their values, so a key is never printed.
  console.error("usage: AGENTBASE_URL=<url> AGENTBASE_OPERATOR_KEY=<key> node scripts/restore.ts <user_id> <YYYY-MM-DD>");
  exit(2);
}
const [userId, date] = args.data;

const prompt = createInterface({ input: stdin, output: stdout });
const typed = await prompt.question(`Restore ${date}'s backup into user ${userId}? This replaces all of its data. Type the user id to confirm: `);
prompt.close();
if (typed.trim() !== userId) {
  console.error("Not confirmed. Nothing changed.");
  exit(1);
}

const res = await fetch(new URL("/operator/restore", settings.data.AGENTBASE_URL), {
  method: "POST",
  headers: { authorization: `Bearer ${settings.data.AGENTBASE_OPERATOR_KEY}`, "content-type": "application/json" },
  body: JSON.stringify({ user_id: userId, date, confirm: userId }),
});
console.log(`${res.status} ${await res.text()}`);
exit(res.ok ? 0 : 1);
