import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { startSession } from "../session/start.ts";
import { seal } from "../credentials/vault.ts";
import {
  putConnection, appendEvent, appendEvents, authenticate, createKey, createOrg, listEvents, migrate, revokeKey, sendMessage, stopSession,
} from "./store.ts";

const OWNER = { user: null, role: "owner" } as const;

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const a = await createOrg(db, "acme");
  const b = await createOrg(db, "other");
  await putConnection(db, a.id, "e2b", "default", seal(Buffer.alloc(32), "e2b-test-key")); // a session needs a sandbox connection (P14.1 D3)
  await putConnection(db, b.id, "e2b", "default", seal(Buffer.alloc(32), "e2b-test-key"));
  return { db, a, b };
}

async function sessionOn(t: Awaited<ReturnType<typeof setup>>) {
  const session = await startSession(t.db, t.a.id, { queueCap: 10, text: "hello", user: null });
  return { session };
}

test("migrate can run twice", async () => {
  const { db } = await setup();
  await migrate(db);
});

test("a key resolves to its org, is stored only as a hash, and fails once revoked (G2, D3)", async () => {
  const { db, a } = await setup();
  const { id, key } = await createKey(db, a.id, null);
  assert.equal(await authenticate(db, key), a.id);

  const stored = JSON.stringify((await db.query("SELECT * FROM api_keys")).rows);
  assert.ok(!stored.includes(key), "the plain key must not be in the database");
  assert.ok(stored.includes(key.slice(0, 8)), "the display prefix is kept");

  assert.equal(await authenticate(db, "ab_" + "x".repeat(43)), null);
  assert.equal(await authenticate(db, "not a key"), null);

  await revokeKey(db, a.id, id, OWNER);
  assert.equal(await authenticate(db, key), null);
});

test("another org cannot revoke a key", async () => {
  const { db, a, b } = await setup();
  const { id, key } = await createKey(db, a.id, null);
  await assert.rejects(revokeKey(db, b.id, id, OWNER));
  assert.equal(await authenticate(db, key), a.id);
});

test("an empty org name is rejected", async () => {
  const { db } = await setup();
  await assert.rejects(createOrg(db, ""));
});

test("events get gap-free sequence numbers and replay after a given one (D4)", async () => {
  const t = await setup();
  const { session } = await sessionOn(t);
  // Creating the session already wrote its message and status events.
  assert.deepEqual((await listEvents(t.db, t.a.id, session.id)).map((e) => e.kind), ["message", "session_status"]);

  const events = await Promise.all(
    (["turn_started", "message", "turn_completed"] as const).map((kind) =>
      appendEvent(t.db, t.a.id, session.id, { kind, payload: { n: kind } })),
  );
  assert.deepEqual(events.map((e) => e.seq).sort(), [3, 4, 5]);
  assert.deepEqual((await listEvents(t.db, t.a.id, session.id)).map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual((await listEvents(t.db, t.a.id, session.id, 4)).map((e) => e.seq), [5]);
});

test("a batch is stored in order with consecutive sequence numbers, or not at all (D4)", async () => {
  const t = await setup();
  const { session } = await sessionOn(t);
  // The log positions are unique per message, so the batch belongs to one (as a turn's does).
  const [{ id: message_id }] = (await t.db.query("SELECT id FROM messages WHERE session_id = $1", [session.id])).rows as { id: string }[];
  const batch = [
    { message_id, kind: "message" as const, payload: { delta: "a" }, log_end: 10 },
    { message_id, kind: "message" as const, payload: { delta: "b" }, log_end: 20 },
    { message_id, kind: "turn_completed" as const, payload: {}, log_end: 30 },
  ];
  await appendEvents(t.db, t.a.id, session.id, batch);
  const stored = await listEvents(t.db, t.a.id, session.id);
  assert.deepEqual(stored.map((e) => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(stored.slice(2).map((e) => [e.kind, e.payload]), batch.map((b) => [b.kind, b.payload]));
  const logEnds = (await t.db.query("SELECT log_end FROM events WHERE session_id = $1 AND seq >= 3 ORDER BY seq", [session.id])).rows;
  assert.deepEqual(logEnds, [{ log_end: 10 }, { log_end: 20 }, { log_end: 30 }]);

  // Another org's batch matches no session row, so it is refused and stores nothing.
  await assert.rejects(appendEvents(t.db, t.b.id, session.id, batch), /not found/);
  assert.equal((await listEvents(t.db, t.a.id, session.id)).length, 5);
  // The batch is all or nothing: a repeated log position is refused as a whole.
  await assert.rejects(appendEvents(t.db, t.a.id, session.id, [{ message_id, kind: "message", payload: {}, log_end: 10 }]));
  assert.equal((await listEvents(t.db, t.a.id, session.id)).length, 5);
});

test("an event holding a plain API key is rejected, in the payload or the raw line (L1)", async () => {
  const t = await setup();
  const { session } = await sessionOn(t);
  const { key } = await createKey(t.db, t.a.id, null);
  await assert.rejects(appendEvent(t.db, t.a.id, session.id, { kind: "message", payload: { text: key } }));
  await assert.rejects(appendEvent(t.db, t.a.id, session.id, { kind: "message", payload: {}, raw: key }));
  assert.equal((await listEvents(t.db, t.a.id, session.id)).length, 2);
});

test("another org cannot see or write a session (L2)", async () => {
  const t = await setup();
  const { session } = await sessionOn(t);
  await appendEvent(t.db, t.a.id, session.id, { kind: "message", payload: {} });

  assert.deepEqual(await listEvents(t.db, t.b.id, session.id), []);
  await assert.rejects(appendEvent(t.db, t.b.id, session.id, { kind: "message", payload: {} }));
  await assert.rejects(sendMessage(t.db, t.b.id, session.id, "hi", undefined, null, 10));
  await assert.rejects(stopSession(t.db, t.b.id, session.id));
  await assert.rejects(startSession(t.db, t.b.id, { queueCap: 10, bot: "triage", text: "hi", user: null }), /no bot named triage/);
});

test("an event kind outside the normalized set is rejected (P1.3 D6)", async () => {
  const t = await setup();
  const { session } = await sessionOn(t);
  await assert.rejects(appendEvent(t.db, t.a.id, session.id, { kind: "paused" as never, payload: {} }));
});
