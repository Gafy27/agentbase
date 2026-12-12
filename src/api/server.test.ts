import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { open, seal } from "../credentials/vault.ts";
import { newSecret, SessionListing } from "../storage/entities.ts";
import { appendEvent, createKey, createOrg, hashSecret, migrate, putConnection } from "../storage/store.ts";
import { createServer, ServerConfig } from "./server.ts";

// The provider check in tests: only this key is accepted, and the refusal echoes what it was given (P8.1 D4).
const GOOD_KEY = "e2b-good-key";
const probe = async (_provider: string, key: string) => { if (key !== GOOD_KEY) throw new Error(`unknown key ${key}`); };

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const [a, b] = [await createOrg(db, "acme"), await createOrg(db, "other")];
  await putConnection(db, a.id, "e2b", "default", seal(Buffer.alloc(32), "e2b-test-key")); // a session needs a sandbox connection (P14.1 D3)
  const secret = randomBytes(32);
  const server = createServer(db, { pollMs: 10, secret, probe }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = (key: string) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${key}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => undefined) as any };
  };
  const stream = (key: string, id: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/sessions/${id}/events`, { headers: { authorization: `Bearer ${key}`, ...headers } });
  const as = async (org: { id: string }) => { const { key } = await createKey(db, org.id, null); return { call: call(key), key }; };
  // A person with a role in an org, and a CLI token that works in it (P9.1 D1, Q53).
  const person = async (org: { id: string }, email: string, role: string) => {
    const { id } = (await db.query("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [email])).rows[0] as { id: string };
    await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [org.id, id, role]);
    const token = newSecret();
    await db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [id, org.id, hashSecret(token)]);
    return { id, call: call(token), token };
  };
  const acme = await as(a);
  const other = await as(b);
  // The worker (P2.1) is not built: this is its part of a turn.
  const finishTurn = async (id: string) => {
    await appendEvent(db, a.id, id, { kind: "turn_completed", payload: {} });
    await appendEvent(db, a.id, id, { kind: "session_status", payload: { status: "idle" } });
    await db.query("UPDATE sessions SET status = 'idle' WHERE id = $1", [id]);
    await db.query("UPDATE messages SET state = 'done' WHERE session_id = $1", [id]);
  };
  // A bot belongs to a person (P17.1 D3): the maker signs in, and owns the bot the chat tests use.
  const maker = await person(a, "maker@acme.test", "member");
  const bot = await maker.call("POST", "/bots", { name: "support-triage", harness: "claude-code", model: "claude-sonnet-5-5" });
  return { db, a, b, person, secret, server, base, acme: acme.call, acmeKey: acme.key, other: other.call, stream, finishTurn, maker, bot };
}

const ids = (sse: string) => [...sse.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
const kinds = (sse: string) => [...sse.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);

test("the stream checks for new events every 150 ms unless configured otherwise", () => {
  assert.equal(ServerConfig.parse({}).pollMs, 150);
  assert.throws(() => ServerConfig.parse({ pollMs: 0 }));
});

test("a call without a valid key is refused", async () => {
  const t = await setup();
  assert.equal((await fetch(t.base + "/bots")).status, 401);
  assert.equal((await fetch(t.base + "/bots", { headers: { authorization: "Bearer nope" } })).status, 401);
  t.server.close();
});

test("a bot is its maker's: made, listed, and edited by the person, never by a key (P17.1 D1, D3, D5)", async () => {
  const t = await setup();
  assert.equal(t.bot.status, 201);
  assert.deepEqual(t.bot.body, { name: "support-triage", harness: "claude-code", model: "claude-sonnet-5-5", session_id: null, created_at: t.bot.body.created_at });
  assert.equal((await t.maker.call("POST", "/bots", { name: "support-triage", harness: "claude-code", model: "claude-sonnet-5-5" })).status, 409, "a name is taken");
  assert.equal((await t.maker.call("POST", "/bots", { name: "codex-bot", harness: "codex", model: "gpt-5-codex" })).status, 409, "codex has no credential path yet (P17.1 D5)");
  assert.equal((await t.maker.call("POST", "/bots", { name: "mixed", harness: "codex", model: "claude-sonnet-5-5" })).status, 409, "the model must run on the harness");
  assert.equal((await t.maker.call("POST", "/bots", { name: "no-model", harness: "claude-code" })).status, 400, "a model is required");
  assert.equal((await t.maker.call("POST", "/bots", { name: "with-instructions", harness: "claude-code", model: "claude-sonnet-5-5", instructions: "x" })).status, 400, "no instructions (P17.1 D6)");
  assert.equal((await t.maker.call("POST", "/bots", { name: "Bad Name", harness: "claude-code", model: "claude-sonnet-5-5" })).status, 400);
  assert.equal((await t.maker.call("POST", "/bots", { name: "off", harness: "claude-code", model: "claude-opus-5-5" })).status, 201);
  assert.deepEqual((await t.maker.call("GET", "/bots")).body.map((b: { name: string }) => b.name), ["off", "support-triage"]);
  assert.deepEqual((await t.other("GET", "/bots")).status, 403, "an org key is not a person");
  assert.equal((await t.acme("POST", "/bots", { name: "k", harness: "claude-code", model: "claude-sonnet-5-5" })).status, 403);

  const edited = await t.maker.call("PATCH", "/bots/support-triage", { harness: "claude-code", model: "claude-haiku-5-5" });
  assert.equal(edited.body.model, "claude-haiku-5-5");
  assert.equal((await t.maker.call("PATCH", "/bots/support-triage", { harness: "codex", model: "gpt-5-codex" })).status, 409);
  const audit = await t.db.query("SELECT action, detail FROM audit_log WHERE action = 'bot.edit'");
  assert.deepEqual(audit.rows, [{ action: "bot.edit", detail: { from: { harness: "claude-code", model: "claude-sonnet-5-5" }, to: { harness: "claude-code", model: "claude-haiku-5-5" } } }]);
  t.server.close();
});

test("a chat: create answers running, a message during a turn queues, one sent when idle starts a turn, and stop ends it (D1, D3, D4, D5, P17.3 D4)", async () => {
  const t = await setup();
  const created = await t.acme("POST", "/sessions", { message: "List failing tests" });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, "running");
  const id = created.body.id;

  const queued = await t.acme("POST", `/sessions/${id}/messages`, { message: "again" });
  assert.equal(queued.status, 202, "a message during a turn waits in the queue");
  assert.equal(queued.body.state, "queued");
  assert.equal((await t.acme("GET", `/sessions/${id}`)).body.status, "running", "the turn keeps the session");

  await t.finishTurn(id);
  assert.equal((await t.acme("GET", `/sessions/${id}`)).body.status, "idle");
  const sent = await t.acme("POST", `/sessions/${id}/messages`, { message: "and now?" });
  assert.equal(sent.status, 202);
  assert.equal((await t.acme("GET", `/sessions/${id}`)).body.status, "running");

  const stopped = await t.acme("POST", `/sessions/${id}/stop`);
  assert.equal(stopped.body.status, "stopped");
  assert.equal((await t.acme("POST", `/sessions/${id}/stop`)).body.status, "stopped");
  assert.equal((await t.acme("POST", `/sessions/${id}/messages`, { message: "too late" })).status, 409);

  // The stream replays everything, in order, and ends because the session is stopped (D2, L1, L2).
  const text = await (await t.stream(t.acmeKey, id)).text();
  assert.deepEqual(ids(text), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(kinds(text), ["message", "session_status", "message", "turn_completed", "session_status", "message", "session_status", "session_status"]);
  t.server.close();
});

test("a client that reconnects with its last id gets every later event once (G2)", async () => {
  const t = await setup();
  const { body: { id } } = await t.acme("POST", "/sessions", { message: "hi" });

  // Live tail: the stream is open before the later events exist.
  const live = t.stream(t.acmeKey, id, { "last-event-id": "1" });
  await t.finishTurn(id);
  await t.acme("POST", `/sessions/${id}/stop`);
  assert.deepEqual(ids(await (await live).text()), [2, 3, 4, 5]);

  assert.deepEqual(ids(await (await t.stream(t.acmeKey, id, { "last-event-id": "4" })).text()), [5]);
  assert.deepEqual(ids(await (await t.stream(t.acmeKey, id, { "last-event-id": "5" })).text()), []);
  t.server.close();
});

test("a repeated idempotency key never makes a second session or message (D1)", async () => {
  const t = await setup();
  const req = { message: "hi", idempotency_key: "k1" };
  const [first, again] = [await t.acme("POST", "/sessions", req), await t.acme("POST", "/sessions", req)];
  assert.equal(again.body.id, first.body.id);
  assert.equal((await t.db.query("SELECT 1 FROM messages")).rows.length, 1);

  await t.finishTurn(first.body.id);
  const msg = { message: "more", idempotency_key: "m1" };
  const [m1, m2] = [await t.acme("POST", `/sessions/${first.body.id}/messages`, msg), await t.acme("POST", `/sessions/${first.body.id}/messages`, msg)];
  assert.equal(m2.status, 202);
  assert.equal(m2.body.id, m1.body.id);
  assert.equal((await t.db.query("SELECT 1 FROM messages")).rows.length, 2);
  t.server.close();
});

test("a bot has one session: its first chat makes it, and every later chat sends to it (P17.1 D4)", async () => {
  const t = await setup();
  const first = await t.maker.call("POST", "/sessions", { bot: "support-triage", message: "hi" });
  assert.equal(first.status, 201);
  assert.ok(first.body.bot_id, "the session is the bot's");
  assert.equal((await t.maker.call("POST", "/sessions", { bot: "support-triage", message: "second" })).status, 201, "a running session queues the next message");
  await t.finishTurn(first.body.id);
  const later = await t.maker.call("POST", "/sessions", { bot: "support-triage", message: "later" });
  assert.equal(later.body.id, first.body.id, "the same session comes back");
  assert.equal((await t.db.query("SELECT 1 FROM sessions")).rows.length, 1);
  assert.equal((await t.maker.call("GET", "/bots")).body[0].session_id, first.body.id);
  assert.equal((await t.acme("POST", "/sessions", { bot: "support-triage", message: "hi" })).status, 404, "a key sees no bot: a bot is a person's");
  assert.equal((await t.other("POST", "/sessions", { bot: "support-triage", message: "hi" })).status, 404);
  t.server.close();
});

test("another org sees nothing of a session (L2), and bad requests are 4xx", async () => {
  const t = await setup();
  const { body: { id } } = await t.acme("POST", "/sessions", { message: "hi" });
  for (const [method, path] of [["GET", ""], ["POST", "/stop"], ["POST", "/messages"]]) {
    assert.equal((await t.other(method!, `/sessions/${id}${path}`, method === "POST" ? { message: "x" } : undefined)).status, 404);
  }
  assert.equal((await t.stream(t.acmeKey, id).then((r) => r.status)), 200);
  assert.equal((await fetch(`${t.base}/sessions/${id}/events`, { headers: { authorization: "Bearer ab_" + "x".repeat(43) } })).status, 401);

  assert.equal((await t.other("POST", "/sessions", { sandbox: { id: "shared-dev" }, message: "hi" })).status, 404, "another org's sandbox is not found");
  assert.equal((await t.acme("POST", "/sessions", { agent: "a", message: "hi" })).status, 400, "agents are gone: a session has no agent field (P17.1 D7)");
  assert.equal((await t.acme("POST", "/sessions", { message: "" })).status, 400);
  assert.equal((await t.acme("GET", "/sessions/not-a-uuid")).status, 400);
  assert.equal((await t.acme("GET", "/nowhere")).status, 404);
  t.server.close();
  t.server.closeAllConnections();
});

test("a message holding an API key is refused (P1.2 L1)", async () => {
  const t = await setup();
  const { body: { id } } = await t.acme("POST", "/sessions", { message: "hi" });
  await t.finishTurn(id);
  const res = await t.acme("POST", `/sessions/${id}/messages`, { message: `use ${t.acmeKey}` });
  assert.equal(res.status, 400);
  assert.equal((await t.acme("GET", `/sessions/${id}`)).body.status, "idle");
  t.server.close();
});

test("a named sandbox is created, shown, and refused while a session on it is running or idle (P5.1 D1, D7)", async () => {
  const t = await setup();
  const box = { id: "shared-dev", provider: "e2b", cpu: 2, memory_gib: 4 };
  assert.equal((await t.acme("POST", "/sandboxes", box)).status, 201);
  assert.equal((await t.acme("POST", "/sandboxes", box)).status, 200, "the same settings again are not an error");
  assert.equal((await t.acme("POST", "/sandboxes", { ...box, cpu: 4, memory_gib: 8 })).status, 409);
  assert.equal((await t.acme("POST", "/sandboxes", { id: "big", provider: "e2b", cpu: 3, memory_gib: 4 })).status, 400, "a size no provider offers is refused by zod");
  assert.equal((await t.acme("POST", "/sandboxes", { id: "Bad_Name", provider: "e2b" })).status, 400);
  assert.deepEqual((await t.acme("GET", "/sandboxes")).body.map((s: { id: string; active_sessions: number }) => [s.id, s.active_sessions]), [["shared-dev", 0]]);
  assert.equal((await t.acme("GET", "/sandboxes/nope")).status, 404);
  assert.equal((await t.other("GET", "/sandboxes/shared-dev")).status, 404, "another organization cannot read it");

  // A session names its record when it is made (P14.1 D3), and the record's machine is then shared by every session on it.
  const { body: { id } } = await t.acme("POST", "/sessions", { sandbox: { id: "shared-dev" }, message: "hi" });
  assert.equal((await t.acme("DELETE", "/sandboxes/shared-dev")).status, 409, "a running session holds it");
  await t.finishTurn(id);
  assert.equal((await t.acme("DELETE", "/sandboxes/shared-dev")).status, 409, "an idle session holds it too");
  await t.acme("POST", `/sessions/${id}/stop`);
  assert.equal((await t.acme("DELETE", "/sandboxes/shared-dev")).status, 204);
  assert.equal((await t.acme("GET", "/sandboxes/shared-dev")).status, 404);
  assert.equal((await t.acme("POST", "/sandboxes", box)).status, 201, "a deleted name can be used again");
  t.server.close();
});

test("a provider key is checked, sealed and never returned; a refused key is not stored (P8.1 D1, D2, D4)", async () => {
  const t = await setup();
  const owner = await t.person(t.a, "owner@acme.test", "owner");
  await t.db.query("DELETE FROM sandbox_connections"); // setup adds one; this test adds its own
  const refused = await owner.call("POST", "/providers", { provider: "e2b", key: "e2b-bad-key" });
  assert.equal(refused.status, 422);
  assert.equal(JSON.stringify(refused.body).includes("e2b-bad-key"), false, "the refusal does not repeat the key");
  assert.equal(((await t.db.query("SELECT count(*)::int AS n FROM sandbox_connections")).rows[0] as { n: number }).n, 0);

  const added = await owner.call("POST", "/providers", { provider: "e2b", key: GOOD_KEY });
  assert.equal(added.status, 201);
  assert.equal(added.body.name, "default", "a missing name is the default connection");
  assert.equal(JSON.stringify(added.body).includes(GOOD_KEY), false, "the reply never carries the key");

  const [row] = (await t.db.query("SELECT sealed FROM sandbox_connections")).rows as { sealed: Uint8Array }[];
  assert.equal(Buffer.from(row!.sealed).includes(GOOD_KEY), false, "the database holds no plain key");
  assert.equal(open(t.secret, Buffer.from(row!.sealed)), GOOD_KEY);

  const listed = await owner.call("GET", "/providers");
  assert.deepEqual(listed.body.map((c: { provider: string; name: string }) => [c.provider, c.name]), [["e2b", "default"]]);
  assert.equal(JSON.stringify(listed.body).includes(GOOD_KEY), false);
  t.server.close();
});

test("a connection a sandbox runs on cannot be removed until that sandbox is deleted (P8.1 D6)", async () => {
  const t = await setup();
  const owner = await t.person(t.a, "owner@acme.test", "owner");
  await owner.call("POST", "/providers", { provider: "e2b", name: "work", key: GOOD_KEY });
  assert.equal((await t.acme("POST", "/sandboxes", { id: "shared-dev", provider: "e2b", connection: "work" })).status, 201);
  assert.equal((await owner.call("DELETE", "/providers/e2b?name=work")).status, 409, "a sandbox still runs on it");
  assert.equal((await t.acme("DELETE", "/sandboxes/shared-dev")).status, 204);
  assert.equal((await owner.call("DELETE", "/providers/e2b?name=work")).status, 204);
  assert.equal((await owner.call("DELETE", "/providers/e2b?name=work")).status, 404);
  t.server.close();
});

test("GET /health answers without a key, for the container's liveness check (P7.1 B-46)", async () => {
  const { server, base } = await setup();
  try {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    server.close();
  }
});

test("the session list shows what the caller may see, gives a title only to the person who started it, and pages (P13.1 D5, P9.1 D5)", async () => {
  const t = await setup();
  try {
    const ana = await t.person(t.a, "ana@acme.test", "member");
    const owner = await t.person(t.a, "owner@acme.test", "owner");
    const anas = await ana.call("POST", "/sessions", { message: "Ana's private prompt\nsecond line" });
    const orgs = await t.acme("POST", "/sessions", { message: "org-wide run" }); // no person: the org's
    const owners = await owner.call("POST", "/sessions", { message: "owner's prompt" });
    const listed = (body: unknown) => z.array(SessionListing).parse(body);
    const rowOf = (body: unknown, id: string) => {
      const row = listed(body).find((r) => r.id === id);
      assert.ok(row, `no row for ${id}`);
      return row;
    };

    const asAna = await ana.call("GET", "/sessions");
    assert.equal(asAna.status, 200);
    assert.equal(listed(asAna.body).find((r) => r.id === owners.body.id), undefined, "a member does not see the owner's session");
    assert.deepEqual({ ...rowOf(asAna.body, anas.body.id), created_at: 0, last_activity: 0 }, {
      id: anas.body.id, bot: null, status: "running", created_at: 0, last_activity: 0, mine: true, title: "Ana's private prompt",
    }, "the title is the first line only");
    assert.equal(rowOf(asAna.body, orgs.body.id).title, null, "the org's session has no person, so no title");
    assert.equal(rowOf(asAna.body, orgs.body.id).mine, false);

    const asOwner = await owner.call("GET", "/sessions");
    assert.equal(rowOf(asOwner.body, anas.body.id).title, null, "an owner sees the session but not the text");
    assert.equal(rowOf(asOwner.body, anas.body.id).mine, false);
    assert.equal(rowOf(asOwner.body, owners.body.id).title, "owner's prompt");

    assert.deepEqual(listed((await ana.call("GET", "/sessions?mine=true")).body).map((r) => r.id), [anas.body.id]);
    assert.equal((await ana.call("GET", "/sessions?limit=1")).body.length, 1);
    assert.equal((await ana.call("GET", "/sessions?limit=0")).status, 400);
    assert.equal((await ana.call("GET", "/sessions?limit=101")).status, 400);
    assert.equal((await ana.call("GET", "/sessions?mine=maybe")).status, 400);
    assert.equal((await t.other("GET", "/sessions")).body.length, 0, "another org sees none of these (L2)");
  } finally {
    t.server.close();
    t.server.closeAllConnections();
  }
});

test("a session needs no bot; models and the org's default provider are read and set, and any member changes a session's model (P14.1 D1, D3, D9, D11)", async () => {
  const t = await setup();
  const owner = await t.person(t.a, "owner@acme.test", "owner");
  const started = await t.acme("POST", "/sessions", { message: "hi" });
  assert.equal(started.status, 201);
  assert.equal(started.body.bot_id, null);
  assert.equal(started.body.model, "claude-sonnet-5-5");

  const models = await t.acme("GET", "/models");
  assert.equal(models.body[0].id, "claude-sonnet-5-5", "the default comes first");
  assert.equal(models.body[0].default, true);
  assert.deepEqual(models.body.map((m: { id: string }) => m.id).sort(), ["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5", "claude-sonnet-5-5", "gpt-5-codex"]);

  // The org's default provider is an owner's or admin's act; a key is not a person (P14.1 D3, L4).
  assert.equal((await t.acme("PUT", "/default-provider", { provider: "e2b" })).status, 403);
  assert.equal((await owner.call("PUT", "/default-provider", { provider: "daytona" })).status, 409, "no daytona connection");
  assert.equal((await owner.call("PUT", "/default-provider", { provider: "e2b" })).status, 204);
  assert.deepEqual((await owner.call("GET", "/default-provider")).body, { provider: "e2b" });

  // Any member changes a session's model, and the next message runs on it (L5).
  const { id } = started.body;
  const changed = await owner.call("PATCH", `/sessions/${id}`, { model: "claude-opus-5-5" });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.model, "claude-opus-5-5");
  assert.equal((await owner.call("PATCH", `/sessions/${id}`, { model: "nope" })).status, 409);
  assert.equal((await t.acme("PATCH", `/sessions/${id}`, { model: "claude-haiku-5-5" })).status, 403, "a key without a person cannot");
  t.server.close();
});
