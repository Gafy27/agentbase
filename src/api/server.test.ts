import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { appendEvent, createKey, createOrg, migrate } from "../storage/store.ts";
import { createServer, ServerConfig } from "./server.ts";

const EXAMPLE = readFileSync(new URL("../agent-spec/examples/support-triage.agent.yaml", import.meta.url), "utf8");

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const [a, b] = [await createOrg(db, "acme"), await createOrg(db, "other")];
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32) }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = (key: string) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${key}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const stream = (key: string, id: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/sessions/${id}/events`, { headers: { authorization: `Bearer ${key}`, ...headers } });
  const as = async (org: { id: string }) => { const { key } = await createKey(db, org.id); return { call: call(key), key }; };
  const acme = await as(a);
  const other = await as(b);
  // The worker (P2.1) is not built: this is its part of a turn.
  const finishTurn = async (id: string) => {
    await appendEvent(db, a.id, id, { kind: "turn_completed", payload: {} });
    await appendEvent(db, a.id, id, { kind: "session_status", payload: { status: "idle" } });
    await db.query("UPDATE sessions SET status = 'idle' WHERE id = $1", [id]);
    await db.query("UPDATE messages SET state = 'done' WHERE session_id = $1", [id]);
  };
  return { db, server, base, acme: acme.call, acmeKey: acme.key, other: other.call, stream, finishTurn, applied: await acme.call("POST", "/agents", { yaml: EXAMPLE }) };
}

const ids = (sse: string) => [...sse.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
const kinds = (sse: string) => [...sse.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);

test("the stream checks for new events every 150 ms unless configured otherwise", () => {
  assert.equal(ServerConfig.parse({}).pollMs, 150);
  assert.throws(() => ServerConfig.parse({ pollMs: 0 }));
});

test("a call without a valid key is refused", async () => {
  const t = await setup();
  assert.equal((await fetch(t.base + "/agents")).status, 401);
  assert.equal((await fetch(t.base + "/agents", { headers: { authorization: "Bearer nope" } })).status, 401);
  t.server.close();
});

test("apply and list agents (G1)", async () => {
  const t = await setup();
  assert.equal(t.applied.status, 200);
  assert.equal(t.applied.body.created, true);
  assert.equal((await t.acme("POST", "/agents", { yaml: EXAMPLE })).body.created, false);
  assert.equal((await t.acme("POST", "/agents", { yaml: "not: an agent" })).status, 422);

  const list = await t.acme("GET", "/agents");
  assert.deepEqual(list.body, [{ name: t.applied.body.agent, version: 1, version_id: t.applied.body.versionId }]);
  assert.deepEqual((await t.other("GET", "/agents")).body, []);
  t.server.close();
});

test("a chat: create answers running, a message is refused while running, accepted when idle, and stop ends it (D1, D3, D4, D5)", async () => {
  const t = await setup();
  const created = await t.acme("POST", "/sessions", { agent: t.applied.body.agent, message: "List failing tests" });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, "running");
  const id = created.body.id;

  assert.equal((await t.acme("POST", `/sessions/${id}/messages`, { message: "again" })).status, 409);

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
  assert.deepEqual(ids(text), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(kinds(text), ["message", "session_status", "turn_completed", "session_status", "message", "session_status", "session_status"]);
  t.server.close();
});

test("a client that reconnects with its last id gets every later event once (G2)", async () => {
  const t = await setup();
  const { body: { id } } = await t.acme("POST", "/sessions", { version_id: t.applied.body.versionId, message: "hi" });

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
  const req = { agent: t.applied.body.agent, message: "hi", idempotency_key: "k1" };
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

test("create pins the latest version at that moment (D1)", async () => {
  const t = await setup();
  const { body: { id } } = await t.acme("POST", "/sessions", { agent: t.applied.body.agent, message: "hi" });
  await t.acme("POST", "/agents", { yaml: EXAMPLE.replace("Never close a ticket.", "Never close or reopen a ticket.") });
  const { body: second } = await t.acme("POST", "/sessions", { agent: t.applied.body.agent, message: "hi" });
  const { rows } = await t.db.query("SELECT v.number FROM sessions s JOIN agent_versions v ON v.id = s.agent_version_id ORDER BY s.created_at");
  assert.deepEqual(rows, [{ number: 1 }, { number: 2 }]);
  assert.notEqual(id, second.id);
  t.server.close();
});

test("another org sees nothing of a session (L2), and bad requests are 4xx", async () => {
  const t = await setup();
  const { body: { id } } = await t.acme("POST", "/sessions", { agent: t.applied.body.agent, message: "hi" });
  for (const [method, path] of [["GET", ""], ["POST", "/stop"], ["POST", "/messages"]]) {
    assert.equal((await t.other(method!, `/sessions/${id}${path}`, method === "POST" ? { message: "x" } : undefined)).status, 404);
  }
  assert.equal((await t.stream(t.acmeKey, id).then((r) => r.status)), 200);
  assert.equal((await fetch(`${t.base}/sessions/${id}/events`, { headers: { authorization: "Bearer ab_" + "x".repeat(43) } })).status, 401);

  assert.equal((await t.other("POST", "/sessions", { agent: t.applied.body.agent, message: "hi" })).status, 404);
  assert.equal((await t.acme("POST", "/sessions", { agent: "a", version_id: "b", message: "hi" })).status, 400);
  assert.equal((await t.acme("POST", "/sessions", { agent: t.applied.body.agent, message: "" })).status, 400);
  assert.equal((await t.acme("GET", "/sessions/not-a-uuid")).status, 400);
  assert.equal((await t.acme("GET", "/nowhere")).status, 404);
  t.server.close();
  t.server.closeAllConnections();
});

test("a message holding an API key is refused (P1.2 L1)", async () => {
  const t = await setup();
  const { body: { id } } = await t.acme("POST", "/sessions", { agent: t.applied.body.agent, message: "hi" });
  await t.finishTurn(id);
  const res = await t.acme("POST", `/sessions/${id}/messages`, { message: `use ${t.acmeKey}` });
  assert.equal(res.status, 400);
  assert.equal((await t.acme("GET", `/sessions/${id}`)).body.status, "idle");
  t.server.close();
});
