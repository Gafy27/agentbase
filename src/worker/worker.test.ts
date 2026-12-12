import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { seal } from "../credentials/vault.ts";
import { ImageBuildError } from "../sandbox/provision.ts";
import { startSession } from "../session/start.ts";
import { connectSubscription, createBot, createOrg, createSandbox, deleteSandbox, getSession, listEvents, migrate, putConnection, saveToolConnection, sendMessage, stopSession } from "../storage/store.ts";
import { claudeCode } from "../harness/claude-code.ts";
import { buildLock } from "./connections.ts";
import { FakeSandbox, fakeHarness, line } from "./fakes.ts";
import { reconcile, sweepIdle } from "./maintenance.ts";
import { DeviceOfflineError, type Adapters } from "./ports.ts";
import { claimTurn } from "./queue.ts";
import { runTurn } from "./turn.ts";
import { WorkerConfig, startWorker } from "./worker.ts";
import { MemoryConfig } from "../memory/memory.ts";
import { EpochConfig } from "../memory/epochs.ts";

const KEY = randomBytes(32);
const TOKEN = "sk-ant-oat01-test-token";
const USER = randomUUID();
const PROXY = "https://models.test";
const NO_TOOLS = { env: {} };
const cfg = (worker: string) => ({ worker, leaseMs: 30_000, pollMs: 1, attempts: 3, secret: KEY, modelProxyUrl: PROXY, tools: NO_TOOLS, memory: MemoryConfig.parse({}), context: EpochConfig.parse({}) });
const WORKER = { AGENTBASE_SECRET_KEY: KEY.toString("base64"), AGENTBASE_MODEL_PROXY_URL: PROXY, pollMs: 5, leaseMs: 1000, sweepMs: 5, reconcileMs: 5 };
const ok = [line("message", { text: "hi" }, "h-1"), line("tool_call", { name: "héllo" }), line("turn_completed")];

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  // The one person in the org, with a subscription connected (P3.3 D2).
  await db.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'owner@acme.test', 'x')", [USER]);
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [org.id, USER]);
  await connectSubscription(db, USER, "anthropic", seal(KEY, TOKEN), new Date(Date.now() + 60_000));
  // One stored key for e2b (P8.1): the worker opens it per call and builds the fake from it.
  await putConnection(db, org.id, "e2b", "default", seal(KEY, "e2b-test-key"));
  const sandbox = new FakeSandbox();
  const adapters: Adapters = {
    sandbox: () => sandbox,
    harnesses: { "claude-code": fakeHarness, codex: fakeHarness },
  };
  const start = (text = "hello", user: string | null = USER, sandbox?: { id: string }) => startSession(db, org.id, { queueCap: 10, text, user, sandbox });
  const claim = async (worker: string) => {
    const turn = await claimTurn(db, worker, 30_000);
    assert.ok(turn, "a message should be claimable");
    return turn;
  };
  const expireLease = () => db.query("UPDATE messages SET lease_expires_at = now() - interval '1 second' WHERE state = 'running'");
  const events = async (id: string) => (await listEvents(db, org.id, id)).map((e) => [e.seq, e.kind] as const);
  const rows = async (sql: string) => (await db.query(sql)).rows as Record<string, unknown>[];
  return { db, org, sandbox, adapters, start, claim, expireLease, events, rows };
}

test("a session with no sandbox provider is refused when it is made, and says how to add one (P8.1 D5, P14.1 D3)", async () => {
  const t = await setup();
  await t.db.query("DELETE FROM sandbox_connections");
  await assert.rejects(t.start(), /provider add <provider>/);
  assert.deepEqual(await t.rows("SELECT count(*)::int AS n FROM sessions"), [{ n: 0 }]);
  assert.equal(t.sandbox.boxes.size, 0);
});

/** P14.1 D5: a turn posts what it connected and what it skipped. With no GitHub or Firecrawl enabled here, both are skipped. */
const NOTICE = { status: "running", reason: "connections: firecrawl: skipped, not enabled on this service; github: skipped, not enabled on this service; mcp: skipped, not enabled on this service" };

test("a turn stores each log line once, ends idle and starts the idle clock (G1, D1-D3)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.scripts.push(ok);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));

  assert.deepEqual((await t.events(session.id)).map(([, k]) => k), ["message", "session_status", "session_status", "message", "tool_call", "turn_completed", "session_status"]);
  assert.deepEqual((await t.events(session.id)).map(([s]) => s), [1, 2, 3, 4, 5, 6, 7]);
  const stored = await listEvents(t.db, t.org.id, session.id);
  // log_end counts bytes, not characters: "é" is two.
  const ends = ok.map((_, i) => Buffer.byteLength(ok.slice(0, i + 1).join("\n") + "\n"));
  assert.deepEqual(stored.slice(3, 6).map((e) => e.raw), ok);
  assert.deepEqual(await t.rows("SELECT log_end FROM events WHERE log_end IS NOT NULL ORDER BY seq"), ends.map((log_end) => ({ log_end })));

  const after = await getSession(t.db, t.org.id, session.id);
  assert.equal(after.status, "idle");
  assert.equal(after.harness_session_id, "h-1");
  assert.deepEqual(await t.rows("SELECT state, lease_owner, process_id IS NOT NULL AS started FROM messages"), [{ state: "done", lease_owner: null, started: true }]);
  assert.deepEqual(await t.rows("SELECT state, base_image_tag, idle_at IS NOT NULL AS idles FROM machines"), [{ state: "running", base_image_tag: "fake-1", idles: true }]);
});

test("a log line that is not an event stores nothing, but its bytes still count toward the next offset (P3.2 D6)", async () => {
  const t = await setup();
  const session = await t.start();
  const noise = "stderr: not an event";
  t.sandbox.scripts.push([line("message", { text: "hi" }, "h-1"), noise, line("turn_completed")]);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));

  const stored = await listEvents(t.db, t.org.id, session.id);
  assert.deepEqual(stored.map((e) => e.kind), ["message", "session_status", "session_status", "message", "turn_completed", "session_status"]);
  const [, end] = await t.rows("SELECT log_end FROM events WHERE log_end IS NOT NULL ORDER BY seq").then((r) => r.map((x) => x.log_end));
  assert.equal(end, Buffer.byteLength([line("message", { text: "hi" }, "h-1"), noise, line("turn_completed")].join("\n") + "\n"));
});

test("a worker that dies mid-turn: another takes the message after the lease expires, losing and repeating nothing (G1, D1-D3)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.scripts.push(ok);
  t.sandbox.onRead = (n) => { if (n === 3) throw new Error("worker died"); };
  await assert.rejects(runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1")), /worker died/);
  const partial = await t.events(session.id);
  assert.equal(partial.length, 5); // the notice and two lines stored before the crash

  // The lease is still live, so nobody else may take the turn.
  assert.equal(await claimTurn(t.db, "w2", 30_000), null);
  await t.expireLease();

  t.sandbox.onRead = () => {};
  await runTurn(t.db, t.adapters, cfg("w2"), await t.claim("w2"));
  assert.deepEqual((await t.events(session.id)).map(([, k]) => k),
    ["message", "session_status", "session_status", "message", "tool_call", "turn_completed", "session_status"]);
  assert.equal(t.sandbox.commands.length, 1, "the harness started once");
  assert.equal(t.sandbox.boxes.size, 1);
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
});

test("a crash after the sandbox was created adopts it rather than making a second (D4)", async () => {
  const t = await setup();
  await t.start();
  t.sandbox.crashAfterCreate = true;
  await assert.rejects(runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1")), /died after create/);
  assert.deepEqual(await t.rows("SELECT state, provider_sandbox_id FROM machines"), [{ state: "creating", provider_sandbox_id: null }]);

  t.sandbox.crashAfterCreate = false;
  t.sandbox.scripts.push(ok);
  await t.expireLease();
  await runTurn(t.db, t.adapters, cfg("w2"), await t.claim("w2"));
  assert.equal(t.sandbox.boxes.size, 1);
  assert.deepEqual(await t.rows("SELECT state, provider_sandbox_id FROM machines"), [{ state: "running", provider_sandbox_id: "box-1" }]);
});

test("the first sandbox on a connection waits for the base image, tells the session, and is made only after it is built (P6.1)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.scripts.push(ok);
  let claimed = false;
  t.sandbox.ensureImage = async (spec, lock, progress) => {
    assert.equal(spec.image, null);
    assert.equal(t.sandbox.boxes.size, 0, "no sandbox exists while the image builds");
    claimed = await lock.claim("agentbase-x", 1000);
    await progress("building");
    await lock.release("agentbase-x");
  };
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.ok(claimed);
  assert.equal(t.sandbox.boxes.size, 1);
  const notices = (await listEvents(t.db, t.org.id, session.id)).filter((e) => e.kind === "session_status" && e.payload.reason);
  assert.deepEqual(notices.map((e) => e.payload), [{ status: "running", reason: "building the base image, a few minutes" }, NOTICE]);
  assert.deepEqual(await t.rows("SELECT * FROM image_builds"), [], "the claim is released");
  assert.equal((await t.rows("SELECT state FROM messages"))[0]!.state, "done");
});

test("a build that fails fails the turn with the provider error and the image name, and makes no sandbox (P6.1)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.ensureImage = async () => { throw new ImageBuildError("agentbase-x", new Error("401 bad key")); };
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.equal(t.sandbox.boxes.size, 0);
  const failed = (await listEvents(t.db, t.org.id, session.id)).find((e) => e.kind === "turn_failed");
  assert.match(String(failed?.payload.reason), /agentbase-x.*401 bad key/);
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "failed");
});

test("a sandbox adopted after a crash does not trigger a build (P6.1)", async () => {
  const t = await setup();
  await t.start();
  t.sandbox.crashAfterCreate = true;
  await assert.rejects(runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1")), /died after create/);
  t.sandbox.crashAfterCreate = false;
  t.sandbox.scripts.push(ok);
  t.sandbox.ensureImage = async () => { throw new Error("must not build"); };
  await t.expireLease();
  await runTurn(t.db, t.adapters, cfg("w2"), await t.claim("w2"));
  assert.deepEqual(await t.rows("SELECT state FROM machines"), [{ state: "running" }]);
});

test("a build claim is held by one connection at a time, and one older than the limit may be taken over (P6.1)", async () => {
  const t = await setup();
  const one = buildLock(t.db, t.org.id, "instabox", "default");
  const other = buildLock(t.db, t.org.id, "instabox", "default");
  const elsewhere = buildLock(t.db, t.org.id, "instabox", "second");
  assert.equal(await one.claim("img", 60_000), true);
  assert.equal(await other.claim("img", 60_000), false, "a live build holds it");
  assert.equal(await elsewhere.claim("img", 60_000), true, "another connection is another account");
  await t.db.query("UPDATE image_builds SET started_at = now() - interval '31 minutes' WHERE connection = 'default'");
  assert.equal(await other.claim("img", 30 * 60_000), true, "a dead build is taken over");
  assert.equal(await one.claim("img", 30 * 60_000), false);
  await other.release("img");
  assert.equal(await one.claim("img", 60_000), true);
});

test("a process that exits without a result fails the turn but leaves the session usable (P3.2 D6)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.scripts.push([line("message", { text: "partial" })]);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  const kinds = (await t.events(session.id)).map(([, k]) => k);
  assert.deepEqual(kinds.slice(-3), ["message", "turn_failed", "session_status"]);
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
  assert.deepEqual(await t.rows("SELECT state FROM messages"), [{ state: "failed" }]);
});

test("stopping the session cancels the turn: the harness is killed and the session stays stopped (P3.2 D5)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.scripts.push(ok);
  t.sandbox.onRead = async (n) => { if (n === 1) await stopSession(t.db, t.org.id, session.id); };
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.ok(t.sandbox.calls.some((c) => c.startsWith("kill")));
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "stopped");
  assert.deepEqual(await t.rows("SELECT state FROM messages"), [{ state: "failed" }]);
  assert.equal((await t.events(session.id)).at(-1)![1], "turn_failed");
});

test("idle sandboxes are paused after their deadline and resumed with the same conversation (D5, G3)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.scripts.push(ok);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));

  assert.equal(await sweepIdle(t.db, t.adapters, KEY), 0, "the grace period has not passed");
  await t.db.query("UPDATE machines SET idle_at = now() - interval '1 second'");
  assert.equal(await sweepIdle(t.db, t.adapters, KEY), 1);
  assert.equal(await sweepIdle(t.db, t.adapters, KEY), 0);
  assert.deepEqual([...t.sandbox.boxes.values()].map((b) => b.state), ["paused"]);

  await sendMessage(t.db, t.org.id, session.id, "again", undefined, null, 10);
  t.sandbox.scripts.push([line("turn_completed")]);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.deepEqual([...t.sandbox.boxes.values()].map((b) => b.state), ["running"]);
  assert.match(t.sandbox.commands[1]!, /h-1 again$/, "the second run resumes the harness session");
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
});

test("a session whose sandbox is gone fails instead of waiting (D5)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.scripts.push(ok);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  await t.db.query("UPDATE machines SET idle_at = now() - interval '1 second'");
  await sweepIdle(t.db, t.adapters, KEY);
  t.sandbox.boxes.clear();

  await sendMessage(t.db, t.org.id, session.id, "again", undefined, null, 10);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "failed");
  assert.deepEqual((await t.rows("SELECT state FROM messages ORDER BY created_at")).map((r) => r.state), ["done", "failed"]);
});

test("an unexpected error is retried, and after the last attempt fails only the turn, with its reason", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.create = async () => { throw new Error("quota used"); };
  const capped = (worker: string) => ({ ...cfg(worker), attempts: 2 });
  await assert.rejects(runTurn(t.db, t.adapters, capped("w1"), await t.claim("w1")), /quota used/);
  assert.deepEqual(await t.rows("SELECT state FROM messages"), [{ state: "running" }], "the first attempt leaves it to another worker");
  await t.expireLease();
  await runTurn(t.db, t.adapters, capped("w2"), await t.claim("w2"));
  assert.deepEqual(await t.rows("SELECT state, attempts FROM messages"), [{ state: "failed", attempts: 2 }]);
  assert.deepEqual(await t.rows("SELECT payload->>'reason' AS reason FROM events WHERE kind = 'turn_failed'"), [{ reason: "gave up after 2 attempts: quota used" }]);
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
});

test("a key the harness prints is masked in the stored event, and the turn goes on", async () => {
  const t = await setup();
  const session = await t.start();
  const leaked = `abm_${"x".repeat(43)}`;
  t.sandbox.scripts.push([line("message", { text: `env: ${leaked}` }), line("turn_completed")]);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  const stored = await listEvents(t.db, t.org.id, session.id);
  assert.ok(!JSON.stringify(stored).includes(leaked));
  assert.ok(stored.some((e) => e.kind === "message" && e.payload.text === "env: [redacted]"));
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
});

test("a turn of a session stopped while it waited ends without touching the provider", async () => {
  const t = await setup();
  const session = await t.start();
  await stopSession(t.db, t.org.id, session.id);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.equal(t.sandbox.boxes.size, 0);
  assert.deepEqual(await t.rows("SELECT state FROM messages"), [{ state: "failed" }]);
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "stopped");
});

test("a device that does not answer fails the message, leaves the session usable, and names the device (P16.1 D5)", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.create = async () => { throw new DeviceOfflineError("device laptop is offline"); };
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
  assert.deepEqual((await t.rows("SELECT state FROM messages")).map((r) => r.state), ["failed"]);
  assert.deepEqual((await t.rows("SELECT payload->>'reason' AS reason FROM events WHERE kind = 'turn_failed'")), [{ reason: "device laptop is offline" }]);
});

test("the reconciler destroys orphans and finished sessions' sandboxes, and fails sessions whose sandbox vanished (L1)", async () => {
  const t = await setup();
  const kept = await t.start();
  t.sandbox.scripts.push(ok);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  await t.sandbox.create({}, "6f1c0a9e-0000-4000-8000-000000000000"); // tagged, but no row: a crash before the row existed

  assert.equal(await reconcile(t.db, t.adapters, KEY), 1);
  assert.deepEqual([...t.sandbox.boxes.keys()], ["box-1"]);
  assert.equal((await getSession(t.db, t.org.id, kept.id)).status, "idle", "a live session's sandbox is left alone");

  await stopSession(t.db, t.org.id, kept.id);
  assert.equal(await reconcile(t.db, t.adapters, KEY), 1);
  assert.equal(t.sandbox.boxes.size, 0);
  assert.deepEqual(await t.rows("SELECT state FROM machines"), [{ state: "destroyed" }]);
  assert.equal(await reconcile(t.db, t.adapters, KEY), 0);

  const lost = await t.start();
  t.sandbox.scripts.push(ok);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  t.sandbox.boxes.clear();
  await reconcile(t.db, t.adapters, KEY);
  assert.equal((await getSession(t.db, t.org.id, lost.id)).status, "failed");
});

test("two workers claiming at once never share a message, and a session has one open message (D1, L2)", async () => {
  const t = await setup();
  const session = await t.start();
  const claims = await Promise.all(["w1", "w2", "w3"].map((w) => claimTurn(t.db, w, 30_000)));
  assert.equal(claims.filter(Boolean).length, 1);
  await assert.rejects(t.db.query("INSERT INTO messages (session_id, author, text) VALUES ($1, 'user', 'x')", [session.id]));
});

test("the lease must outlast a few polls", () => {
  const env = { AGENTBASE_SECRET_KEY: KEY.toString("base64"), AGENTBASE_MODEL_PROXY_URL: PROXY };
  assert.throws(() => WorkerConfig.parse({ ...env, pollMs: 1000, leaseMs: 1000 }));
  assert.deepEqual(WorkerConfig.parse(env).pollMs, 250);
  assert.throws(() => WorkerConfig.parse({}), "the worker refuses to start without the key");
  assert.throws(() => WorkerConfig.parse({ AGENTBASE_SECRET_KEY: env.AGENTBASE_SECRET_KEY }), "or without the proxy's address");
});

test("a started worker runs a turn end to end and stops cleanly", async () => {
  const t = await setup();
  const session = await t.start();
  t.sandbox.scripts.push(ok);
  const stop = startWorker(t.db, t.adapters, WORKER);
  for (let i = 0; i < 200 && (await getSession(t.db, t.org.id, session.id)).status !== "idle"; i++) await new Promise((r) => setTimeout(r, 10));
  await stop();
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
});

test("a session without its creator's subscription fails before any sandbox is created (P3.3 D4)", async () => {
  const t = await setup();
  const session = await t.start("hello", null);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.deepEqual((await t.events(session.id)).map(([, k]) => k), ["message", "session_status", "turn_failed", "session_status"]);
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "failed");
  assert.equal(t.sandbox.boxes.size, 0);
  assert.deepEqual(t.sandbox.commands, []);
});

test("a session's turn runs under the started worker with a placeholder in the command, never the token, and its events are stored in order (G1, L1, D1-D3)", async () => {
  const t = await setup();
  const session = await t.start("hello");
  t.sandbox.scripts.push(ok);
  const stop = startWorker(t.db, t.adapters, WORKER);
  for (let i = 0; i < 200 && (await getSession(t.db, t.org.id, session.id)).status !== "idle"; i++) await new Promise((r) => setTimeout(r, 10));
  await stop();

  assert.deepEqual(await t.events(session.id), [[1, "message"], [2, "session_status"], [3, "session_status"], [4, "message"], [5, "tool_call"], [6, "turn_completed"], [7, "session_status"]]);
  // The fake harness is not the Claude Code adapter, so the command is the fake's plus the proxy environment.
  assert.match(t.sandbox.commands.join(), new RegExp(`^ANTHROPIC_BASE_URL='${PROXY}' CLAUDE_CODE_OAUTH_TOKEN='abm_[\\w-]{43}' CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1' run claude-sonnet-5-5 new hello$`));
  assert.ok(!t.sandbox.commands.join().includes(TOKEN));
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
  assert.deepEqual(await t.rows("SELECT message_id FROM model_tokens"), [], "the placeholder is deleted when the turn ends (D8)");
});

test("a session on a Codex model fails with its reason before any sandbox is created (P10.1 D6, P14.1 D11)", async () => {
  const t = await setup();
  const session = await startSession(t.db, t.org.id, { queueCap: 10, text: "hello", user: USER, model: "gpt-5-codex" });
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  const failed = (await listEvents(t.db, t.org.id, session.id)).find((e) => e.kind === "turn_failed");
  assert.match(String(failed?.payload.reason), /OpenAI API key/);
  assert.equal(t.sandbox.boxes.size, 0);
});

const RECORD = { provider: "e2b", cpu: 2, memory_gib: 4, image: null, timeout_minutes: 10, connection: null } as const;

test("sessions on one named sandbox share one machine, and it pauses only when none of them is active (P5.1 D1-D6)", async () => {
  const t = await setup();
  await createSandbox(t.db, t.org.id, "shared-dev", RECORD);
  const a = await t.start("first", USER, { id: "shared-dev" });
  const b = await t.start("second", USER, { id: "shared-dev" });
  assert.equal(t.sandbox.boxes.size, 0, "a record starts no machine until a session needs one (D3)");

  t.sandbox.scripts.push(ok, ok);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  assert.equal(t.sandbox.boxes.size, 1, "the second session finds the first one's machine");

  await t.db.query("UPDATE machines SET idle_at = now() - interval '1 second' WHERE name = 'shared-dev'");
  await sendMessage(t.db, t.org.id, b.id, "again", undefined, null, 10);
  assert.equal(await sweepIdle(t.db, t.adapters, KEY), 0, "a running session keeps the machine up, though its idle time is past");

  t.sandbox.scripts.push([line("turn_completed")]);
  await runTurn(t.db, t.adapters, cfg("w1"), await t.claim("w1"));
  await t.db.query("UPDATE machines SET idle_at = now() - interval '1 second' WHERE name = 'shared-dev'");
  assert.equal(await sweepIdle(t.db, t.adapters, KEY), 1);
  assert.deepEqual([...t.sandbox.boxes.values()].map((box) => box.state), ["paused"]);

  await stopSession(t.db, t.org.id, a.id);
  await reconcile(t.db, t.adapters, KEY);
  assert.equal(t.sandbox.boxes.size, 1, "stopping one session does not destroy the named machine (D6)");
});

test("a session whose named sandbox was deleted fails before it starts a machine (P5.1 D7)", async () => {
  const t = await setup();
  await createSandbox(t.db, t.org.id, "shared-dev", RECORD);
  await deleteSandbox(t.db, t.org.id, "shared-dev");

  await assert.rejects(t.start("hello", USER, { id: "shared-dev" }), /no sandbox named shared-dev/, "the record is gone when the session is made (P14.1 D3)");
  assert.equal(t.sandbox.boxes.size, 0);
});

const FIRECRAWL = "https://agentbase-firecrawl.test";

test("a turn that lists Firecrawl runs with a placeholder and the gateway address, never the key (P12.1 D4, D9, L1)", async () => {
  const t = await setup();
  await saveToolConnection(t.db, t.org.id, USER, { connector: "firecrawl", account: "", sealed: seal(KEY, "fc-real-key") });
  const session = await t.start("hello");
  t.sandbox.scripts.push(ok);
  const stop = startWorker(t.db, t.adapters, { ...WORKER, AGENTBASE_FIRECRAWL_URL: FIRECRAWL });
  for (let i = 0; i < 200 && (await getSession(t.db, t.org.id, session.id)).status !== "idle"; i++) await new Promise((r) => setTimeout(r, 10));
  await stop();
  assert.match(t.sandbox.commands.join(), new RegExp(`FIRECRAWL_API_KEY='abm_[\\w-]{43}' FIRECRAWL_API_URL='${FIRECRAWL}'`));
  assert.ok(!t.sandbox.commands.join().includes("fc-real-key"));
  assert.deepEqual(await t.rows("SELECT connector FROM model_tokens"), [], "the placeholders are deleted when the turn ends");
  assert.equal((await t.rows("SELECT action, detail->>'connections' AS connections FROM audit_log WHERE action = 'turn.connections'")).length, 1);
});

test("a turn that lists Firecrawl without a connection skips it, names it, and still runs (P12.1 D5, P14.1 D5)", async () => {
  const t = await setup();
  const session = await t.start("hello");
  t.sandbox.scripts.push(ok);
  await runTurn(t.db, t.adapters, { ...cfg("w1"), tools: { env: { AGENTBASE_FIRECRAWL_URL: FIRECRAWL } } }, await t.claim("w1"));
  assert.equal(t.sandbox.boxes.size, 1, "the turn runs without the skipped connector");
  assert.equal(t.sandbox.commands.join().includes("FIRECRAWL_API_KEY"), false);
  assert.ok((await listEvents(t.db, t.org.id, session.id)).some((e) => String(e.payload.reason).includes("firecrawl: skipped, no connection")));
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
});

// P18.1 D8: the turn command for one fixed turn, with the real Claude Code adapter. Placeholders are random, so each one is replaced
// by its position in the command. The snapshot must hold after the launch planner moves the command's construction.
const SNAPSHOT_MCP = "https://agentbase-mcp.test";
const SNAPSHOT_MEMORY = "https://agentbase-memory.test";
const SNAPSHOT = readFileSync(new URL("./turn-command.snapshot.txt", import.meta.url), "utf8").trimEnd();
test("the Claude Code turn command for a fixed turn is unchanged by the launch planner (P18.1 D8, L2)", async () => {
  const t = await setup();
  const server = { url: "https://mcp.example.test/mcp", header: { name: "X-Api-Key", value: "sk-live-SECRET-42" } };
  await createBot(t.db, t.org.id, USER, { name: "triage", harness: "claude-code", model: "claude-sonnet-5-5" });
  await saveToolConnection(t.db, t.org.id, USER, { connector: "firecrawl", account: "", sealed: seal(KEY, "fc-real-key") });
  await saveToolConnection(t.db, t.org.id, null, { connector: "mcp", account: "docs", sealed: seal(KEY, JSON.stringify(server)), details: { host: "mcp.example.test" } });
  const session = await startSession(t.db, t.org.id, { queueCap: 10, text: "hello", user: USER, bot: "triage" });
  await t.db.query("UPDATE sessions SET harness_session_id = 's-1', brief = 'BRIEF. ' WHERE id = $1", [session.id]);
  t.sandbox.scripts.push(ok);
  await runTurn(t.db, { ...t.adapters, harnesses: { "claude-code": claudeCode, codex: fakeHarness } },
    { ...cfg("w1"), memory: MemoryConfig.parse({ AGENTBASE_MEMORY_URL: SNAPSHOT_MEMORY }), tools: { env: { AGENTBASE_FIRECRAWL_URL: FIRECRAWL, AGENTBASE_MCP_URL: SNAPSHOT_MCP } } },
    await t.claim("w1"));
  let n = 0;
  const normalized = t.sandbox.commands[0]!
    .replace(/abm_[\w-]{43}/g, () => `<placeholder ${++n}>`)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/docs-[0-9a-f]{8}/g, "docs-<id>");
  assert.equal(n, 4, "one placeholder for the model, Firecrawl, the MCP server, the memory server");
  assert.equal(normalized, SNAPSHOT);
});

test("a turn with an MCP server runs with its gateway address and placeholder, and the server's address and header stay out of the sandbox (P15.1 G1, G2, L1)", async () => {
  const t = await setup();
  const server = { url: "https://mcp.example.test/mcp", header: { name: "X-Api-Key", value: "sk-live-SECRET-42" } };
  await saveToolConnection(t.db, t.org.id, null, { connector: "mcp", account: "docs", sealed: seal(KEY, JSON.stringify(server)), details: { host: "mcp.example.test" } });
  const session = await t.start("hello");
  t.sandbox.scripts.push(ok);
  await runTurn(t.db, t.adapters, { ...cfg("w1"), tools: { env: { AGENTBASE_MCP_URL: "https://agentbase-mcp.test" } } }, await t.claim("w1"));
  const commands = t.sandbox.commands.join("\n");
  assert.ok(!commands.includes("mcp.example.test") && !commands.includes("sk-live"), "the upstream address and the header value never reach the sandbox");
  assert.equal(t.sandbox.boxes.size, 1, "the turn runs with the server wired in");
  assert.ok((await listEvents(t.db, t.org.id, session.id)).some((e) => String(e.payload.reason).includes("mcp: connected, 1 server")));
  assert.equal((await getSession(t.db, t.org.id, session.id)).status, "idle");
});
