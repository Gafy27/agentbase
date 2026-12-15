// the one process answers an authorised request, refuses an unauthorised one, and on SIGTERM exits 0 with the database unlocked.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

/** A port nothing is listening on, found by binding port 0 and letting it go. */
const freePort = () => new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => done(port));
  });
});

test("one process: authorised request answered, unauthorised refused, SIGTERM exits 0 and unlocks the database", async () => {
  const home = mkdtempSync(join(tmpdir(), "agentbase-serve-"));
  try {
    const dataDir = join(home, ".agentbase");
    mkdirSync(dataDir);
    const port = await freePort();
    const gatewayPort = await freePort();
    const token = randomBytes(32).toString("base64url");
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ token, sealKey: randomBytes(32).toString("base64"), port, gatewayPort }), { mode: 0o600 });

    const child = spawn(process.execPath, [MAIN], { env: { ...process.env, HOME: home, AGENTBASE_HOME: dataDir }, stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(child, "exit");
    await new Promise<void>((done, fail) => {
      child.stdout.on("data", (chunk) => { if (String(chunk).includes("API on")) done(); });
      child.once("exit", (code) => fail(new Error(`exited ${code} before listening`)));
    });

    const base = `http://127.0.0.1:${port}`;
    const denied = await fetch(`${base}/machines`);
    assert.equal(denied.status, 401);
    assert.equal(await denied.text(), "");

    const allowed = await fetch(`${base}/machines`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(allowed.status, 200);
    await allowed.text();

    child.kill("SIGTERM");
    const [code] = await exited;
    assert.equal(code, 0);

    const db = new DatabaseSync(join(dataDir, "agentbase.db"));
    db.exec("BEGIN IMMEDIATE; ROLLBACK");
    db.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
