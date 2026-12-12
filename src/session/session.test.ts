// P14.1, P17.1: a session with no bot, where its sandbox and model come from, changing the model, and a bot's session.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { seal } from "../credentials/vault.ts";
import { createOrg, createSandbox, defaultProvider, getSession, listEvents, migrate, putConnection, setDefaultProvider } from "../storage/store.ts";
import { makeBot } from "./bots.ts";
import { resolveModel, resolveSandbox } from "./resolve.ts";
import { changeModel, startSession } from "./start.ts";

const KEY = randomBytes(32);

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  const user = randomUUID();
  await db.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'ana@acme.test', 'x')", [user]);
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [org.id, user]);
  const connect = (provider: "e2b" | "daytona", name = "default") => putConnection(db, org.id, provider, name, seal(KEY, "key"));
  return { db, org: org.id, user, connect };
}

test("a session needs no bot: it takes the default model and the only provider connection, and keeps both (P14.1 D1, D3, D11)", async () => {
  const t = await setup();
  await t.connect("e2b");
  const session = await startSession(t.db, t.org, { queueCap: 10, text: "hello", user: t.user });
  assert.equal(session.bot_id, null);
  assert.equal(session.model, "claude-sonnet-5-5");
  assert.deepEqual([session.provider, session.connection], ["e2b", "default"]);
  assert.equal(session.status, "running");
});

test("several provider connections need a default: refused until one is set, and the org's default is then used (P14.1 D3)", async () => {
  const t = await setup();
  await t.connect("e2b");
  await t.connect("daytona");
  await assert.rejects(startSession(t.db, t.org, { queueCap: 10, text: "hi", user: t.user }), /default-provider <provider>/);

  await setDefaultProvider(t.db, t.org, t.user, "daytona");
  assert.equal(await defaultProvider(t.db, t.org), "daytona");
  const session = await startSession(t.db, t.org, { queueCap: 10, text: "hi", user: t.user });
  assert.equal(session.provider, "daytona");
});

test("a default provider with no connection cannot be set, and clearing it needs no connection (P14.1 D3)", async () => {
  const t = await setup();
  await assert.rejects(setDefaultProvider(t.db, t.org, t.user, "daytona"), /provider add daytona/);
  await setDefaultProvider(t.db, t.org, t.user, null);
  assert.equal(await defaultProvider(t.db, t.org), null);
});

test("with no provider at all, the session is refused and says how to add one; nothing is stored (P14.1 D3)", async () => {
  const t = await setup();
  await assert.rejects(startSession(t.db, t.org, { queueCap: 10, text: "hi", user: t.user }), /provider add <provider>/);
  assert.deepEqual((await t.db.query("SELECT count(*)::int AS n FROM sessions")).rows, [{ n: 0 }]);
});

test("a sandbox named on the request is its record, and a name that is not there is refused (P5.1 D2, P14.1 D3)", async () => {
  const t = await setup();
  await createSandbox(t.db, t.org, "shared", { provider: "e2b", cpu: null, memory_gib: null, image: null, timeout_minutes: 10, connection: null });
  const placed = await resolveSandbox(t.db, t.org, { id: "shared" });
  assert.deepEqual([placed.provider, placed.connection], [null, null]);
  assert.ok(placed.machine_id);
  await assert.rejects(resolveSandbox(t.db, t.org, { id: "missing" }), /no sandbox named missing/);
});

test("the model is the one named, else the default; a disabled or unknown one is refused (P14.1 D11)", async () => {
  const t = await setup();
  await t.connect("e2b");
  const named = await startSession(t.db, t.org, { queueCap: 10, text: "hi", model: "claude-opus-5-5", user: t.user });
  assert.equal(named.model, "claude-opus-5-5");
  await t.db.query("UPDATE models SET enabled = false WHERE id = 'claude-opus-5-5'");
  await assert.rejects(resolveModel(t.db, "claude-opus-5-5"), /not an enabled model/);
  await assert.rejects(resolveModel(t.db, "no-such-model"), /not an enabled model/);
});

test("a bot's first chat makes its session on the bot's model; a later chat sends to that session, and a model in the request is refused (P17.1 D4, D5)", async () => {
  const t = await setup();
  await t.connect("e2b");
  await makeBot(t.db, t.org, t.user, { name: "triage", harness: "claude-code", model: "claude-haiku-5-5" });
  const first = await startSession(t.db, t.org, { queueCap: 10, bot: "triage", text: "hi", user: t.user });
  assert.equal(first.model, "claude-haiku-5-5");
  assert.ok(first.bot_id);
  await assert.rejects(startSession(t.db, t.org, { queueCap: 10, bot: "triage", text: "x", model: "claude-opus-5-5", user: t.user }), /runs claude-haiku-5-5/);
  await assert.rejects(startSession(t.db, t.org, { queueCap: 10, bot: "triage", text: "x", user: null }), /no bot named triage/, "a key sees no bot");
  await t.db.query("UPDATE messages SET state = 'done' WHERE session_id = $1", [first.id]);
  await t.db.query("UPDATE sessions SET status = 'idle' WHERE id = $1", [first.id]);
  const later = await startSession(t.db, t.org, { queueCap: 10, bot: "triage", text: "again", user: t.user });
  assert.equal(later.id, first.id, "the one session comes back");
  assert.equal((await t.db.query("SELECT 1 FROM sessions")).rows.length, 1);
});

test("a bot's session changes model only within its harness, and that change is the bot's (P17.1 D5)", async () => {
  const t = await setup();
  await t.connect("e2b");
  await makeBot(t.db, t.org, t.user, { name: "triage", harness: "claude-code", model: "claude-haiku-5-5" });
  const session = await startSession(t.db, t.org, { queueCap: 10, bot: "triage", text: "hi", user: t.user });
  await t.db.query("UPDATE sessions SET status = 'idle' WHERE id = $1", [session.id]);
  const moved = await changeModel(t.db, t.org, session.id, "claude-opus-5-5", t.user);
  assert.equal(moved.model, "claude-opus-5-5");
  assert.deepEqual((await t.db.query("SELECT model FROM bots WHERE name = 'triage'")).rows, [{ model: "claude-opus-5-5" }]);
  await assert.rejects(changeModel(t.db, t.org, session.id, "gpt-5-codex", t.user), /a bot stays on claude-code/);
});

test("a repeated idempotency key returns the first session, even if the defaults have changed since (D1)", async () => {
  const t = await setup();
  await t.connect("e2b");
  const first = await startSession(t.db, t.org, { queueCap: 10, text: "hi", key: "k1", user: t.user });
  await t.connect("daytona");
  await setDefaultProvider(t.db, t.org, t.user, "daytona");
  const again = await startSession(t.db, t.org, { queueCap: 10, text: "hi", key: "k1", user: t.user });
  assert.equal(again.id, first.id);
  assert.equal(again.provider, "e2b");
});

test("changing the model is audited, posts a notice, and keeps the conversation within one harness (L5, D11)", async () => {
  const t = await setup();
  await t.connect("e2b");
  const session = await startSession(t.db, t.org, { queueCap: 10, text: "hi", user: t.user });
  await t.db.query("UPDATE sessions SET harness_session_id = 'h-1' WHERE id = $1", [session.id]);

  const sameHarness = await changeModel(t.db, t.org, session.id, "claude-opus-5-5", t.user);
  assert.equal(sameHarness.model, "claude-opus-5-5");
  assert.equal(sameHarness.harness_session_id, "h-1");

  const otherHarness = await changeModel(t.db, t.org, session.id, "gpt-5-codex", t.user);
  assert.equal(otherHarness.harness_session_id, null, "the Codex harness starts without the Claude conversation");
  const reasons = (await listEvents(t.db, t.org, session.id)).map((e) => e.payload.reason).filter(Boolean);
  assert.deepEqual(reasons, [
    "model is now claude-opus-5-5",
    "model is now gpt-5-codex; the new harness starts without the earlier conversation",
  ]);
  const audited = await t.db.query("SELECT detail FROM audit_log WHERE action = 'session.model' ORDER BY created_at");
  assert.deepEqual(audited.rows, [
    { detail: { from: "claude-sonnet-5-5", to: "claude-opus-5-5" } },
    { detail: { from: "claude-opus-5-5", to: "gpt-5-codex" } },
  ]);
  assert.equal((await getSession(t.db, t.org, session.id)).model, "gpt-5-codex");
});
