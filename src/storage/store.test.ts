import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { tempDb, type TempDb } from "../test-db.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { machineView, pairedAdesOf } from "./entities.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectSubscription, createMachine, getMachine, init, listConnections, listMachines, listToolConnections, many, markPaired, migrate, mintPlaceholder, open,
  NotFoundError, placeholderCaller, putConnection, saveToolConnection, setHarnessSession, subscriptionSealed,
} from "./store.ts";

const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const SEALED = new Uint8Array([1, 2, 3]);
const LATER = new Date(Date.now() + 3_600_000);

test("init creates one user, and a second init changes nothing", (t) => {
  const db = tempDb();
  t.after(db.close);
  assert.equal(init(db), db.user);
  assert.equal(many(db, z.object({ n: z.number() }), "SELECT count(*) AS n FROM users")[0]?.n, 1);
});

test("a machine is written and read back, with its harness session", (t) => {
  const db = tempDb();
  t.after(db.close);
  const first = createMachine(db, db.user, "dev", SANDBOX);
  assert.equal(first.created, true);
  assert.deepEqual(createMachine(db, db.user, "dev", SANDBOX), { machine: first.machine, created: false });
  assert.throws(() => createMachine(db, db.user, "dev", { ...SANDBOX, cpu: 4 }), /other settings/);

  setHarnessSession(db, db.user, "dev", "conversation-1");
  assert.equal(getMachine(db, db.user, "dev").harness_session_id, "conversation-1");
  assert.deepEqual(listMachines(db, db.user).map((m) => m.name), ["dev"]);
});

test("a machine that does not exist for this user is not found", (t) => {
  const db = tempDb();
  t.after(db.close);
  assert.throws(() => getMachine(db, db.user, "missing"), NotFoundError);
});

test("a row that fails its schema throws on read and is not coerced", (t) => {
  const db = tempDb();
  t.after(db.close);
  db.query("INSERT INTO machines (id, user_id, name, provider, timeout_minutes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ["0198c0de-0000-7000-8000-000000000002", db.user, "dev", "not-a-provider", 10, "2026-12-13T00:00:00.000Z"]);
  assert.throws(() => listMachines(db, db.user));
});

// P20.5.4: with one user, this is the guard against a query that forgot its user_id filter. Each table gets a row for the user
// and a row for a second user; the user's read must return only the user's row.
const scoped: { table: string; write: (db: TempDb, user: string, name: string) => void; names: (db: TempDb, user: string) => string[] }[] = [
  {
    table: "machines",
    write: (db, user, name) => void createMachine(db, user, name, SANDBOX),
    names: (db, user) => listMachines(db, user).map((m) => m.name),
  },
  {
    table: "sandbox_connections",
    write: (db, user, name) => void putConnection(db, user, "e2b", name, SEALED),
    names: (db, user) => listConnections(db, user).map((c) => c.name),
  },
  {
    table: "subscriptions",
    write: (db, user, name) => connectSubscription(db, user, name, SEALED, LATER),
    names: (db, user) => ["alpha", "beta"].filter((p) => subscriptionSealed(db, user, p) !== null),
  },
  {
    table: "connections",
    write: (db, user, name) => void saveToolConnection(db, user, { connector: name, account: "me" }),
    names: (db, user) => listToolConnections(db, user).map((c) => c.connector),
  },
];

for (const { table, write, names } of scoped) {
  test(`${table}: the user's rows are read back, and another user's are not`, (t) => {
    const db = tempDb();
    t.after(db.close);
    const other = randomUser(db);
    write(db, db.user, "alpha");
    write(db, other, "beta");
    assert.deepEqual(names(db, db.user), ["alpha"]);
    assert.deepEqual(names(db, other), ["beta"]);
  });
}

test("placeholders: the caller names the user who minted it", (t) => {
  const db = tempDb();
  t.after(db.close);
  const machine = createMachine(db, db.user, "dev", SANDBOX).machine.id;
  const placeholder = mintPlaceholder(db, db.user, machine, "firecrawl", null);
  assert.equal(placeholderCaller(db, placeholder)?.user_id, db.user);
});

/** A second user as a row, so a query that forgot its user_id filter would return its data. */
function randomUser(db: TempDb): string {
  const id = randomUUID();
  db.query("INSERT INTO users (id) VALUES (?)", [id]);
  return id;
}

test("a database from before agent sessions keeps its rows: the table is renamed, and each row is a Claude Code session", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "old.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE claude_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, machine_id TEXT NOT NULL, repo TEXT, created_at TEXT NOT NULL DEFAULT 'x');
    INSERT INTO claude_sessions (id, user_id, machine_id, repo, created_at) VALUES ('s-1', 'u-1', 'm-1', NULL, '2026-01-01T00:00:00.000Z');`);
  old.close();

  const db = open(file);
  t.after(() => db.close());
  migrate(db);
  assert.deepEqual((db.query("SELECT id, agent FROM agent_sessions") as { id: string; agent: string }[]).map((row) => ({ ...row })), [{ id: "s-1", agent: "claude-code" }]);
  assert.equal(db.query("SELECT name FROM sqlite_master WHERE name = 'claude_sessions'").length, 0, "the old table is gone");
  migrate(db);
  assert.equal((db.query("SELECT count(*) AS n FROM agent_sessions")[0] as { n: number }).n, 1, "a second start changes nothing");
});

test("a machine remembers the service apps it is paired with, once each", (t) => {
  const db = tempDb();
  t.after(db.close);
  createMachine(db, db.user, "dev", SANDBOX);
  assert.deepEqual(machineView(getMachine(db, db.user, "dev")).paired_ades, []);
  markPaired(db, db.user, "dev", "t3");
  markPaired(db, db.user, "dev", "t3");
  assert.deepEqual(machineView(getMachine(db, db.user, "dev")).paired_ades, ["t3"]);
  assert.deepEqual(pairedAdesOf(null), []);
});
