// P3.3: `cloud import`. The local account is read and each sealed value opened before any request. The plaintext goes once, in
// POST /import, to an https server, and only after a yes. The server is a stubbed fetch, so the request body is inspected directly.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "../adapters/sqlite-node.ts";
import { seal } from "../credentials/vault.ts";
import { init } from "../storage/store.ts";
import { runImport } from "./cloud-import.ts";

const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";
const FORGE_KEY = "ghp_NOTAREALTOKEN0123456789abcdefghijkl";
const FORGE_RENEWAL = "ghr_NOTAREALRENEWAL0123456789abcdefgh";
const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-ACCESSNOTREAL", refreshToken: "sk-ant-ort01-REFRESHNOTREAL", expiresAt: 4102444800000 } });
const SECRETS = [E2B_KEY, FORGE_KEY, FORGE_RENEWAL, "sk-ant-ort01-REFRESHNOTREAL"];
const CLOUD = "https://cloud.example.test";

/**
 * A local install with one account: live machines (one named `taken`, which the stub cloud already holds), a device, a destroyed
 * machine, a daytona machine the cloud does not offer, keys, a login, a git connection and a Gmail tool connection.
 * Rows are sealed under one key; config.json names `configKey`, which is the same key unless a test gives another.
 * Sets AGENTBASE_HOME and the cloud address for the test, and restores them after.
 */
function localInstall(t: TestContext, configKey?: Buffer): { configFile: string } {
  const sealKey = randomBytes(32);
  const dir = mkdtempSync(join(tmpdir(), "agentbase-cloud-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, ".agentbase");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const configFile = join(home, "config.json");
  writeFileSync(configFile, JSON.stringify({ token: "local-token", sealKey: (configKey ?? sealKey).toString("base64") }), { mode: 0o600 });

  const saved = { home: process.env.AGENTBASE_HOME, url: process.env.AGENTBASE_URL, token: process.env.AGENTBASE_TOKEN };
  process.env.AGENTBASE_HOME = home;
  process.env.AGENTBASE_URL = CLOUD;
  process.env.AGENTBASE_TOKEN = "session-token";
  t.after(() => {
    for (const [name, value] of [["AGENTBASE_HOME", saved.home], ["AGENTBASE_URL", saved.url], ["AGENTBASE_TOKEN", saved.token]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const db = open(join(home, "agentbase.db"));
  t.after(() => db.close());
  const user = init(db);
  const machine = (name: string, provider: string, state: string | null, deviceTokenHash: string | null = null) =>
    db.run(
      "INSERT INTO machines (id, user_id, name, provider, connection, timeout_minutes, state, device_token_hash) VALUES (?, ?, ?, ?, 'default', 30, ?, ?)",
      [crypto.randomUUID(), user, name, provider, state, deviceTokenHash],
    );
  machine("dev", "e2b", "paused");
  machine("taken", "e2b", "paused");
  machine("old", "daytona", "paused");
  machine("phone", "device", null, "tokenhash");
  machine("gone", "e2b", "destroyed");

  const sealed = (plain: string) => seal(sealKey, plain);
  db.run("INSERT INTO sandbox_connections (user_id, provider, name, sealed) VALUES (?, 'e2b', 'default', ?)", [user, sealed(E2B_KEY)]);
  db.run("INSERT INTO sandbox_connections (user_id, provider, name, sealed) VALUES (?, 'daytona', 'default', ?)", [user, sealed("daytona-key")]);
  db.run("INSERT INTO subscriptions (user_id, provider, sealed, expires_at) VALUES (?, 'anthropic', ?, '2030-01-01T00:00:00.000Z')", [user, sealed(LOGIN)]);
  db.run(
    "INSERT INTO connections (id, user_id, connector, account, sealed, details, access, expires_at, renewal) VALUES (?, ?, 'github', 'github.com', ?, ?, 'write', '2030-01-01T00:00:00.000Z', ?)",
    [crypto.randomUUID(), user, sealed(FORGE_KEY), JSON.stringify({ provider: "github", base_url: "https://github.com", app: { client_id: "Iv1.testclient", login: "octo" } }), sealed(FORGE_RENEWAL)],
  );
  db.run("INSERT INTO connections (id, user_id, connector, account, sealed, access) VALUES (?, ?, 'gmail', '', ?, 'read')", [crypto.randomUUID(), user, sealed("gmail-token")]);
  return { configFile };
}

interface Call { method: string; path: string; body?: any }

/** Stands in for the cloud: the lists it offers, and POST /import, which skips a machine named `taken` as if the account held it. */
function stubCloud(t: TestContext): Call[] {
  const calls: Call[] = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method, path: url.pathname, body });
    if (method === "GET" && url.pathname === "/sandbox-providers") return json([{ name: "e2b", timeout_minutes: { min: 1, max: 1440 } }]);
    if (method === "GET" && url.pathname === "/agents") return json([{ name: "claude-code", label: "Claude Code", binary: "claude", provider: "anthropic" }]);
    if (method === "GET" && url.pathname === "/connectors") return json({ connectors: [{ name: "github" }, { name: "gitlab" }, { name: "bitbucket" }] });
    if (method === "POST" && url.pathname === "/import") {
      const imported: { kind: string; name: string }[] = [];
      const skipped: { kind: string; name: string }[] = [];
      for (const m of body.machines) (m.name === "taken" ? skipped : imported).push({ kind: "machines", name: m.name });
      for (const k of body.sandbox_connections) imported.push({ kind: "sandbox_connections", name: `${k.provider}/${k.name}` });
      for (const s of body.subscriptions) imported.push({ kind: "subscriptions", name: s.provider });
      for (const c of body.connections) imported.push({ kind: "connections", name: `${c.connector}/${c.account}` });
      return json({ imported, skipped });
    }
    return new Response("not found", { status: 404 });
  });
  return calls;
}

/** Captures what the command prints, so a test can check that no value is printed. */
function captureOutput(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  return lines;
}

const neverAsk = async () => {
  throw new Error("the command must not ask when it has nothing to send");
};

test("refuses a local target, and sends nothing", async (t) => {
  localInstall(t);
  delete process.env.AGENTBASE_URL;
  delete process.env.AGENTBASE_TOKEN;
  const calls = stubCloud(t);
  captureOutput(t);
  await assert.rejects(runImport({ dryRun: false, confirm: neverAsk }), /copies into a cloud server/);
  assert.deepEqual(calls, []);
});

test("refuses an address that is not https, and sends nothing", async (t) => {
  localInstall(t);
  process.env.AGENTBASE_URL = "http://127.0.0.1:9";
  const calls = stubCloud(t);
  captureOutput(t);
  await assert.rejects(runImport({ dryRun: false, confirm: neverAsk }), /must be an https address/);
  assert.deepEqual(calls, []);
});

test("a sealKey that did not seal the database stops the command before any request", async (t) => {
  localInstall(t, randomBytes(32));
  const calls = stubCloud(t);
  captureOutput(t);
  await assert.rejects(runImport({ dryRun: false, confirm: neverAsk }), /did not seal it\. Nothing was sent/);
  assert.deepEqual(calls, []);
});

test("a dry run lists what would be sent and what is left out, and sends nothing", async (t) => {
  localInstall(t);
  const calls = stubCloud(t);
  const lines = captureOutput(t);
  await runImport({ dryRun: true, confirm: neverAsk });

  assert.ok(calls.every((c) => c.method === "GET"), "only the server's lists are read");
  assert.ok(lines.includes("will send machines dev"));
  assert.ok(lines.includes("will send machines taken"));
  assert.ok(lines.includes("will send sandbox_connections e2b/default"));
  assert.ok(lines.includes("will send subscriptions anthropic"));
  assert.ok(lines.includes("will send connections github/github.com"));
  const left = `not sent: machines old: daytona is not offered by ${CLOUD}`;
  assert.ok(lines.includes(left));
  assert.ok(lines.includes(`not sent: sandbox_connections daytona/default: daytona is not offered by ${CLOUD}`));
  assert.ok(lines.includes(`not sent: connections gmail/: gmail is not offered by ${CLOUD}`));
  assert.ok(lines.includes("dry run: nothing was sent"));
  assert.ok(!lines.some((l) => l.includes("phone")), "a device is not copied");
  assert.ok(!lines.some((l) => l.includes("gone")), "a destroyed machine is not copied");
});

test("a no at the question sends nothing", async (t) => {
  localInstall(t);
  const calls = stubCloud(t);
  captureOutput(t);
  await assert.rejects(runImport({ dryRun: false, confirm: async () => false }), /not sent: answer y to send/);
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("a yes sends each row once in POST /import, with plaintext, no sandbox id, and prints no value", async (t) => {
  localInstall(t);
  const calls = stubCloud(t);
  const lines = captureOutput(t);
  await runImport({ dryRun: false, confirm: async () => true });

  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  const body = posts[0].body;
  assert.deepEqual(body.machines.map((m: { name: string }) => m.name), ["dev", "taken"]);
  assert.ok(body.machines.every((m: object) => !("provider_sandbox_id" in m)), "a local sandbox is not adopted");
  assert.deepEqual(body.sandbox_connections, [{ provider: "e2b", name: "default", key: E2B_KEY }]);
  assert.equal(body.subscriptions[0].credentials, LOGIN);
  assert.equal(body.connections.length, 1, "gmail is a tool the cloud does not offer");
  assert.equal(body.connections[0].key, FORGE_KEY);
  assert.equal(body.connections[0].renewal, FORGE_RENEWAL);
  assert.equal(body.connections[0].access, "write");
  assert.equal(body.connections[0].details.app.login, "octo");

  assert.ok(lines.includes("imported machines dev"));
  assert.ok(lines.includes("skipped machines taken: already in the cloud"));
  assert.ok(lines.includes("imported connections github/github.com"));
  assert.ok(lines.includes("4 imported, 4 not copied"), `summary line: ${lines.at(-1)}`);
  const printed = lines.join("\n");
  for (const secret of SECRETS) assert.ok(!printed.includes(secret), "no secret is printed");
});

test("the local config and database are read, not changed", async (t) => {
  const { configFile } = localInstall(t);
  stubCloud(t);
  captureOutput(t);
  const before = readFileSync(configFile, "utf8");
  await runImport({ dryRun: false, confirm: async () => true });
  assert.equal(readFileSync(configFile, "utf8"), before);
});
