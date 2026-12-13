import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { createServer } from "../api/server.ts";
import { Config } from "../config.ts";
import { tempDb } from "../test-db.ts";
import { fakeSandbox } from "./fake-sandbox.ts";

const TOKEN = randomBytes(32).toString("base64url");
const CREDENTIALS = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-test", refreshToken: "sk-ant-ort01-test", expiresAt: Date.now() + 3_600_000 } });

/** A server over a temporary database, with a fake sandbox in the given attach category, and one machine named dev on `provider`. */
async function setup(t: { after: (fn: () => void) => void }, variant: "pty" | "ssh", provider: "e2b" | "instabox") {
  const db = tempDb();
  t.after(db.close);
  const config = Config.parse({ dataDir: db.dir, token: TOKEN, sealKey: randomBytes(32).toString("base64") });
  const fake = fakeSandbox(variant);
  const server = createServer(db, { config, secret: Buffer.alloc(32, 1), probe: async () => undefined, sandbox: () => fake.adapter }).listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, token = TOKEN) => {
    const res = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as any) : undefined };
  };
  await call("POST", "/machines", { name: "dev", provider });
  await call("POST", "/providers", { provider, key: "test-key" });
  await call("POST", "/subscriptions", { provider: "anthropic", credentials: CREDENTIALS });
  return { base, call, fake };
}

/** Opens the terminal websocket with `query`. `opened` rejects on a refused handshake; `closed` gives the close code and reason. */
function connect(base: string, query: Record<string, string>, token = TOKEN) {
  const ws = new WebSocket(`${base.replace("http", "ws")}/claude-session/terminal?${new URLSearchParams(query)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  return { ws, opened, closed };
}

/** Waits until `check` holds, for up to two seconds. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check(), "the condition came true in time");
}

test("the terminal endpoint refuses a bad token before it upgrades (P18.2)", async (t) => {
  const { base, call } = await setup(t, "pty", "e2b");
  const { session } = (await call("POST", "/claude-session", { name: "dev" })).body;
  const { ws, opened } = connect(base, { name: "dev", session, cols: "80", rows: "24" }, "wrong");
  t.after(() => ws.terminate());
  await assert.rejects(opened, /401/);
});

test("a provider with no pty is refused on the terminal path, with a close that names it, and nothing else is tried (P18.2)", async (t) => {
  const { base, call, fake } = await setup(t, "ssh", "instabox");
  const { session, attach } = (await call("POST", "/claude-session", { name: "dev" })).body;
  assert.equal(attach, "ssh", "the session says it attaches over ssh");
  const { ws, opened, closed } = connect(base, { name: "dev", session, cols: "80", rows: "24" });
  t.after(() => ws.terminate());
  await opened;
  const close = await closed;
  assert.equal(close.code, 1008);
  assert.match(close.reason, /instabox/, "the close names the provider");
  assert.equal(fake.ptys.length, 0, "no pty was opened");
});

test("a resize frame reaches the pty's resize, input reaches its write, and the session command runs first (P18.2)", async (t) => {
  const { base, call, fake } = await setup(t, "pty", "e2b");
  const { session, command } = (await call("POST", "/claude-session", { name: "dev" })).body;
  const { ws, opened } = connect(base, { name: "dev", session, cols: "80", rows: "24" });
  t.after(() => ws.terminate());
  await opened;
  await until(() => fake.ptys.length === 1);
  assert.equal(fake.ptys[0]!.writes[0], `${command}\n`, "the start command is written first");

  ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 40 }));
  await until(() => fake.ptys[0]!.resizes.length === 1);
  assert.deepEqual(fake.ptys[0]!.resizes[0], { cols: 100, rows: 40 });

  ws.send(Buffer.from("ls\n"));
  await until(() => fake.ptys[0]!.writes.includes("ls\n"));
});

test("the ssh category issues credentials for the CLI's own key, and the pty category refuses it by name (P18.2)", async (t) => {
  const ssh = await setup(t, "ssh", "instabox");
  const started = (await ssh.call("POST", "/claude-session", { name: "dev" })).body;
  const issued = await ssh.call("POST", "/claude-session/ssh", { name: "dev", session: started.session, publicKey: "ssh-ed25519 AAAA cli" });
  assert.equal(issued.status, 201);
  assert.equal(issued.body.certificate, "cert:ssh-ed25519 AAAA cli", "the certificate is for the key the CLI sent");
  assert.equal(issued.body.command, started.command);
  assert.deepEqual(ssh.fake.calls.filter((c) => c.startsWith("ssh:")), [`ssh:sbx-1:3600`]);

  const pty = await setup(t, "pty", "e2b");
  const started2 = (await pty.call("POST", "/claude-session", { name: "dev" })).body;
  const refused = await pty.call("POST", "/claude-session/ssh", { name: "dev", session: started2.session, publicKey: "ssh-ed25519 AAAA cli" });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /e2b/);
});

test("the CLI terminal path has no provider-specific code and reads no provider key from the environment (P18.2)", () => {
  const source = readFileSync(new URL("../cli/claude-shell.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /process\.env/, "the CLI reads no environment variable");
  assert.doesNotMatch(source, /instabox|e2b|daytona|freestyle|@insforge/i, "the CLI names no provider");
});
