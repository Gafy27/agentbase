// Prints the hash of the owner's password, in the form the Worker checks (src/owner.ts). The password is read from a terminal
// with no echo, or from the first line of stdin when stdin is a pipe. Nothing is written to disk.
//
//   node scripts/owner-password.mjs | npx wrangler secret put OWNER_PASSWORD_HASH --env staging
//
// The hash goes to stdout with no trailing newline, so the secret is exactly the hash.
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";

const ROUNDS = 100_000;
const MAX_PASSWORD = 1024;

async function readFromPipe() {
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    rl.close();
    return line;
  }
  return "";
}

function readHidden() {
  return new Promise((resolve) => {
    process.stderr.write("Owner password (typing is hidden): ");
    let text = "";
    const finish = (value) => {
      process.stdin.setRawMode(false);
      process.stdin.off("data", onData);
      process.stdin.pause();
      process.stderr.write("\n");
      resolve(value);
    };
    const onData = (chunk) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\r" || char === "\n") return finish(text);
        if (char === "\u0003") {
          process.stdin.setRawMode(false);
          process.exit(130);
        }
        if (char === "\u007f" || char === "\b") text = text.slice(0, -1);
        else text += char;
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}

const password = process.stdin.isTTY ? await readHidden() : await readFromPipe();
if (password.length === 0) {
  process.stderr.write("No password was given.\n");
  process.exit(1);
}
if (password.length > MAX_PASSWORD) {
  process.stderr.write(`The password must be at most ${MAX_PASSWORD} characters.\n`);
  process.exit(1);
}

const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, ROUNDS, 32, "sha256");
process.stdout.write(`pbkdf2-sha256$${ROUNDS}$${salt.toString("base64url")}$${hash.toString("base64url")}`);
