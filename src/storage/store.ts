// The store for one user's SQLite file. Every query names its user_id, and every row read passes a zod schema in entities.ts.
// The calls are synchronous: node:sqlite is synchronous, so no other request can run between a transaction's statements.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { defaultIdleMinutes, Slug, type SandboxRecord } from "../sandbox/record.ts";
import {
  AgentSessionRow, ConnectionAccess, ConnectorName, EventRow, Json, MachineRow, pairedAdesOf, ProviderConnection, SandboxKey, SubscriptionSealed, ToolConnection, RenewableConnection,
  SubscriptionView, Timestamp, ToolConnectionListed, TurnRow, UserRow,
} from "./entities.ts";
import { type NewEvent, EventKind, StoredEvent, TurnState } from "../agent/events.ts";
import { PermissionMode } from "../agent/approvals.ts";

export type SqlValue = string | number | bigint | Uint8Array | null;

/** The one database handle. `?` placeholders only; `transaction` is BEGIN IMMEDIATE, COMMIT, or ROLLBACK on error. */
export interface Db {
  query(text: string, params?: SqlValue[]): unknown[];
  /** Runs a statement that changes rows, and returns how many it changed. */
  run(text: string, params?: SqlValue[]): { changes: number };
  exec(text: string): void;
  transaction<T>(fn: () => T): T;
  close(): void;
}

/** The target does not exist for this user. */
export class NotFoundError extends Error {}
/** The request is valid, but the current state forbids it. */
export class ConflictError extends Error {}

/** node:sqlite first shipped in Node 22.5. Older Node fails here with a message, not with a missing-module error later. */
const NODE_SQLITE: readonly [number, number] = [22, 5];

export function open(file: string): Db {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < NODE_SQLITE[0] || (major === NODE_SQLITE[0] && minor < NODE_SQLITE[1])) {
    throw new Error(`agentbase needs Node ${NODE_SQLITE.join(".")} or later for node:sqlite; this is ${process.versions.node}`);
  }
  const database = new DatabaseSync(file);
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA journal_mode = WAL");
  return {
    query: (text, params = []) => database.prepare(text).all(...params),
    run: (text, params = []) => ({ changes: Number(database.prepare(text).run(...params).changes) }),
    exec: (text) => database.exec(text),
    transaction<T>(fn: () => T): T {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        database.exec("COMMIT");
        return result;
      } catch (err) {
        database.exec("ROLLBACK");
        throw err;
      }
    },
    close: () => database.close(),
  };
}

/** Every row is parsed by the schema. A row that does not match throws. */
export function many<T extends z.ZodType>(db: Db, schema: T, sql: string, params: SqlValue[] = []): z.output<T>[] {
  return z.array(schema).parse(db.query(sql, params));
}

/** The first row. No row means the target does not exist for this user. */
export function one<T extends z.ZodType>(db: Db, schema: T, sql: string, params: SqlValue[] = []): z.output<T> {
  const [row] = many(db, schema, sql, params);
  if (row === undefined) throw new NotFoundError("not found");
  return row;
}

const SCHEMA = new URL("./schema.sql", import.meta.url);

/** The agent every session recorded before the agent column was. A migration keeps its name as it was then, so it is not read from the registry. */
const LEGACY_AGENT = "claude-code";

/** CREATE TABLE IF NOT EXISTS does not add a column to a table an earlier start made, so each column added after a release is added here. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ["machines", "composio_session_id", "TEXT"],
  ["machines", "composio_mcp_url", "TEXT"],
  ["machines", "composio_expires_at", "TEXT"],
  ["machines", "composio_toolkits", "TEXT"],
  ["machines", "device_token_hash", "TEXT"],
  ["machines", "paired_ades", "TEXT"],
  ["agent_sessions", "model", "TEXT"],
  ["agent_sessions", "ended_at", "TEXT"],
  ["agent_sessions", "policy", `TEXT NOT NULL DEFAULT '${PermissionMode.enum.ask}'`],
  ["agent_sessions", "base_sha", "TEXT"],
  ["agent_sessions", "bundle", "BLOB"],
  ["agent_sessions", "patch", "BLOB"],
  ["turns", "approval_offset", "INTEGER NOT NULL DEFAULT 0"],
  ["connections", "expires_at", "TEXT"],
  ["connections", "renewal", "BLOB"],
];

/** Runs schema.sql in one transaction, then adds the columns an older database lacks. Safe on every start. */
export function migrate(db: Db): void {
  db.transaction(() => {
    // The session table was Claude-only (claude_sessions). A database from before renames it first, so its rows are kept and the schema
    // below does not create an empty table beside it.
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'") as { name: string }[]).map((t) => t.name);
    if (tables.includes("claude_sessions") && !tables.includes("agent_sessions")) db.exec("ALTER TABLE claude_sessions RENAME TO agent_sessions");
    db.exec(readFileSync(SCHEMA, "utf8"));
    // The placeholder table of the removed gateway is dropped: its rows named credentials nothing checks any more.
    db.exec("DROP TABLE IF EXISTS placeholders");
    // Every session recorded before the agent column was a Claude Code session.
    const sessionColumns = db.query("PRAGMA table_info(agent_sessions)") as { name: string }[];
    if (!sessionColumns.some((c) => c.name === "agent")) db.exec(`ALTER TABLE agent_sessions ADD COLUMN agent TEXT NOT NULL DEFAULT '${LEGACY_AGENT}'`);
    for (const [table, column, type] of ADDED_COLUMNS) {
      const columns = db.query(`PRAGMA table_info(${table})`) as { name: string }[];
      if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  });
}

/** Migrates, then makes the one user row if there is none. Returns that user's id. A second call changes nothing. */
export function init(db: Db): string {
  migrate(db);
  db.query("INSERT OR IGNORE INTO users (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM users)", [randomUUID()]);
  return one(db, UserRow, "SELECT id, created_at FROM users").id;
}

// --- Machines: named sandbox records. A machine is kept after it is destroyed, so its name is free again. ---

const MACHINE_COLUMNS = `id, user_id, name, provider, provider_sandbox_id, connection, base_image_tag, image, cpu, memory_gib,
  timeout_minutes, state, idle_at, claimed_until, harness_session_id, created_at, paired_ades`;
const LIVE = "state IS NOT 'destroyed'";

export const listMachines = (db: Db, user: string) =>
  many(db, MachineRow, `SELECT ${MACHINE_COLUMNS} FROM machines WHERE user_id = ? AND ${LIVE} ORDER BY name`, [user]);

/** Every machine that has a provider sandbox, destroyed ones too: their sandbox may still run at the provider. */
export const listSandboxMachines = (db: Db, user: string) =>
  many(db, MachineRow, `SELECT ${MACHINE_COLUMNS} FROM machines WHERE user_id = ? AND provider_sandbox_id IS NOT NULL ORDER BY name`, [user]);

/** Every live machine with a provider sandbox, of every user: the server restores their relays when it starts (src/api/server.ts). */
export const listLiveSandboxMachines = (db: Db) =>
  many(db, MachineRow, `SELECT ${MACHINE_COLUMNS} FROM machines WHERE provider_sandbox_id IS NOT NULL AND ${LIVE} ORDER BY user_id, name`, []);

/** Records that the machine's sandbox was paired with a service ADE (src/ades/core.ts). A delete says where the ADE still lists it. */
export function markPaired(db: Db, user: string, name: string, ade: string): void {
  const row = getMachine(db, user, name);
  const ades = [...new Set([...pairedAdesOf(row.paired_ades), ade])];
  db.query("UPDATE machines SET paired_ades = ? WHERE user_id = ? AND name = ? AND state IS NOT 'destroyed'", [JSON.stringify(ades), user, name]);
}

export const getMachine = (db: Db, user: string, name: string) =>
  one(db, MachineRow, `SELECT ${MACHINE_COLUMNS} FROM machines WHERE user_id = ? AND name = ? AND ${LIVE}`, [user, name]);

const SIZE_KEYS = ["provider", "cpu", "memory_gib", "image", "timeout_minutes", "connection"] as const;

/** Creating the same record again is not an error. The same name with other settings is a conflict. */
export function createMachine(db: Db, user: string, name: string, record: SandboxRecord): { machine: MachineRow; created: boolean } {
  return db.transaction(() => {
    const [existing] = many(db, MachineRow, `SELECT ${MACHINE_COLUMNS} FROM machines WHERE user_id = ? AND name = ? AND ${LIVE}`, [user, name]);
    if (existing) {
      if (SIZE_KEYS.some((key) => existing[key] !== record[key])) throw new ConflictError(`sandbox ${name} exists with other settings`);
      return { machine: existing, created: false };
    }
    db.query(
      `INSERT INTO machines (id, user_id, name, provider, cpu, memory_gib, image, timeout_minutes, connection)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [randomUUID(), user, name, record.provider, record.cpu, record.memory_gib, record.image, record.timeout_minutes, record.connection]);
    return { machine: getMachine(db, user, name), created: true };
  });
}

/**
 * A device machine (docs/devices.md): the computer the owner runs the daemon on. Only the token's hash is stored. A name that is
 * already live is a conflict, so a second token is never issued for it; remove the machine to get a new one.
 */
export function createDeviceMachine(db: Db, user: string, name: string, tokenHash: string): MachineRow {
  return db.transaction(() => {
    const [existing] = many(db, MachineRow, `SELECT ${MACHINE_COLUMNS} FROM machines WHERE user_id = ? AND name = ? AND ${LIVE}`, [user, name]);
    if (existing) throw new ConflictError(`${name} already exists; machines delete ${name} removes it, then create it again for a new token`);
    db.query(
      "INSERT INTO machines (id, user_id, name, provider, timeout_minutes, device_token_hash) VALUES (?, ?, ?, 'device', ?, ?)",
      [randomUUID(), user, name, defaultIdleMinutes(), tokenHash]);
    return getMachine(db, user, name);
  });
}

/** The live device machine a daemon's token belongs to, or null. The token itself never reaches the store: only its hash does. */
export function deviceByToken(db: Db, tokenHash: string): { id: string; user_id: string } | null {
  const [row] = many(db, z.object({ id: z.uuid(), user_id: z.uuid() }),
    `SELECT id, user_id FROM machines WHERE device_token_hash = ? AND provider = 'device' AND ${LIVE}`, [tokenHash]);
  return row ?? null;
}

/**
 * Brings a destroyed machine back when its provider sandbox is still running or paused (a destroy that the provider did not carry out).
 * Only when no live machine holds its name now. Returns false otherwise.
 */
export function reviveMachine(db: Db, user: string, id: string, state: "running" | "paused"): boolean {
  const revived = many(db, z.object({ id: z.uuid() }),
    `UPDATE machines SET state = ? WHERE user_id = ? AND id = ? AND state = 'destroyed'
     AND NOT EXISTS (SELECT 1 FROM machines other WHERE other.user_id = machines.user_id AND other.name = machines.name AND ${LIVE})
     RETURNING id`, [state, user, id]);
  return revived.length > 0;
}

/** Marks the machine destroyed. Its Composio session is left to expire: nothing of the box is kept after it. */
export function destroyMachine(db: Db, user: string, name: string): void {
  one(db, z.object({ id: z.uuid() }), `UPDATE machines SET state = 'destroyed' WHERE user_id = ? AND name = ? AND ${LIVE} RETURNING id`, [user, name]);
}

// --- Agent sessions on a machine. A session is resumed by its id; its directories follow from the id (src/agents/paths.ts). ---

const SESSION_COLUMNS = "id, machine_id, agent, repo, model, policy, ended_at, created_at";

/** The sessions of a machine, newest first. Empty when the machine has none or is not the user's. */
export const listAgentSessions = (db: Db, user: string, machineId: string) =>
  many(db, AgentSessionRow, `SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE user_id = ? AND machine_id = ? ORDER BY created_at DESC`, [user, machineId]);

/** One session of the user's machine. No row is a NotFoundError. */
export const getAgentSession = (db: Db, user: string, machineId: string, id: string) =>
  one(db, AgentSessionRow, `SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE user_id = ? AND machine_id = ? AND id = ?`, [user, machineId, id]);

export function addAgentSession(db: Db, user: string, machineId: string, id: string, agent: string, repo: string | null, model: string | null = null, policy: PermissionMode = PermissionMode.enum.ask): void {
  db.query("INSERT INTO agent_sessions (id, user_id, machine_id, agent, repo, model, policy) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, user, machineId, agent, repo, model, policy]);
}

/** Stores the commit and the bundle a session's project comes from, when it is not cloned from origin (src/acp/core/project.ts). */
export function setSessionBundle(db: Db, user: string, id: string, base_sha: string, bundle: Uint8Array): void {
  db.query("UPDATE agent_sessions SET base_sha = ?, bundle = ? WHERE user_id = ? AND id = ?", [base_sha, bundle, user, id]);
}

/** Stores the uncommitted changes of a session's project, as a patch on its commit (src/acp/core/project.ts). */
export function setSessionPatch(db: Db, user: string, id: string, patch: Uint8Array): void {
  db.query("UPDATE agent_sessions SET patch = ? WHERE user_id = ? AND id = ?", [patch, user, id]);
}

/** The patch of a session's uncommitted changes, or null when there is none. */
export function sessionPatch(db: Db, user: string, id: string): Uint8Array | null {
  const [row] = many(db, z.object({ patch: z.instanceof(Uint8Array).nullable() }), "SELECT patch FROM agent_sessions WHERE user_id = ? AND id = ?", [user, id]);
  return row?.patch ?? null;
}

/** The bundle and its commit of a session, or null when the session is cloned from origin. */
export function sessionBundle(db: Db, user: string, id: string): { base_sha: string; bundle: Uint8Array } | null {
  const [row] = many(db, z.object({ base_sha: z.string().nullable(), bundle: z.instanceof(Uint8Array).nullable() }),
    "SELECT base_sha, bundle FROM agent_sessions WHERE user_id = ? AND id = ?", [user, id]);
  return row && row.base_sha !== null && row.bundle !== null ? { base_sha: row.base_sha, bundle: row.bundle } : null;
}

// --- Agent sessions and turns. A session is an agent_sessions row; a turn and its events are rows of their own. ---

/** One session of the user, on any machine. No row is a NotFoundError. */
export const sessionById = (db: Db, user: string, id: string) =>
  one(db, AgentSessionRow, `SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE user_id = ? AND id = ?`, [user, id]);

/** The machine a session runs on, by its id. */
export const machineById = (db: Db, user: string, id: string) =>
  one(db, MachineRow, `SELECT ${MACHINE_COLUMNS} FROM machines WHERE user_id = ? AND id = ?`, [user, id]);

/** Chooses the model the session's next turn runs. A turn already running keeps the model it started on (src/agent/turns.ts setModel). */
export function setSessionModel(db: Db, user: string, id: string, model: string): void {
  db.query("UPDATE agent_sessions SET model = ? WHERE user_id = ? AND id = ?", [model, user, id]);
}

/** Marks the session ended. The sandbox side is ended by src/session/interactive.ts endAgentSession. */
export function markSessionEnded(db: Db, user: string, id: string): void {
  db.query(`UPDATE agent_sessions SET ended_at = ${timestampNow} WHERE user_id = ? AND id = ?`, [user, id]);
}

const TURN_COLUMNS = "id, user_id, session, prompt, state, sandbox, pid, log_path, read_offset, approval_offset, created_at, ended_at";

export const turnById = (db: Db, user: string, id: string) => one(db, TurnRow, `SELECT ${TURN_COLUMNS} FROM turns WHERE user_id = ? AND id = ?`, [user, id]);

/** The session's running turn, or null. */
export const runningTurnOf = (db: Db, user: string, session: string): TurnRow | null =>
  many(db, TurnRow, `SELECT ${TURN_COLUMNS} FROM turns WHERE user_id = ? AND session = ? AND state = ?`, [user, session, TurnState.enum.running])[0] ?? null;

/** Every running turn, of every user: the turns a restart left without a pump (src/agent/turns.ts resume). */
export const runningTurns = (db: Db): TurnRow[] => many(db, TurnRow, `SELECT ${TURN_COLUMNS} FROM turns WHERE state = ?`, [TurnState.enum.running]);

/** Whether another turn of the session has started its process: the conversation exists, so the next turn resumes it. */
export const hasStartedTurn = (db: Db, user: string, session: string, except: string): boolean =>
  many(db, z.object({ id: z.string() }), "SELECT id FROM turns WHERE user_id = ? AND session = ? AND id <> ? AND pid IS NOT NULL LIMIT 1", [user, session, except]).length > 0;

/** A new turn, running. A second turn while one runs is a conflict (the partial index also refuses it). */
export function addTurn(db: Db, user: string, session: string, id: string, prompt: string): void {
  db.transaction(() => {
    if (runningTurnOf(db, user, session)) throw new ConflictError("a turn is already running in this session");
    db.query("INSERT INTO turns (id, user_id, session, prompt, state) VALUES (?, ?, ?, ?, ?)", [id, user, session, prompt, TurnState.enum.running]);
  });
}

/** Records the process a turn started: where it runs and where its log is. Written before the first poll. */
export function setTurnStarted(db: Db, user: string, id: string, started: { sandbox: string; pid: string; logPath: string }): void {
  db.query("UPDATE turns SET sandbox = ?, pid = ?, log_path = ? WHERE user_id = ? AND id = ?", [started.sandbox, started.pid, started.logPath, user, id]);
}

/**
 * Stores the events a poll read and moves the turn's offset, in one transaction, so a restart resumes exactly after the last stored line.
 * Nothing is stored once the turn is no longer running (a cancel ends it first). `finish` ends the turn in the same transaction.
 */
export function recordTurn(db: Db, user: string, turn: TurnRow, events: NewEvent[], offset: number, finish?: TurnState): void {
  db.transaction(() => {
    if (turnById(db, user, turn.id).state !== TurnState.enum.running) return;
    insertEvents(db, user, turn, events);
    db.query(`UPDATE turns SET read_offset = ?${finish ? `, state = ?, ended_at = ${timestampNow}` : ""} WHERE user_id = ? AND id = ?`,
      finish ? [offset, finish, user, turn.id] : [offset, user, turn.id]);
  });
}

const insertEvents = (db: Db, user: string, turn: TurnRow, events: NewEvent[]) => {
  for (const event of events) {
    db.query("INSERT INTO events (user_id, session, turn, kind, payload) VALUES (?, ?, ?, ?, ?)", [user, turn.session, turn.id, event.kind, JSON.stringify(event)]);
  }
};

/** Stores the approval requests a mailbox read found and moves the mailbox offset, in one transaction. Nothing once the turn has ended. */
export function recordMailbox(db: Db, user: string, turn: TurnRow, events: NewEvent[], offset: number): void {
  db.transaction(() => {
    if (turnById(db, user, turn.id).state !== TurnState.enum.running) return;
    insertEvents(db, user, turn, events);
    db.query("UPDATE turns SET approval_offset = ? WHERE user_id = ? AND id = ?", [offset, user, turn.id]);
  });
}

/** Whether the turn stored a request for this approval id, so an answer names a request the hook is waiting on. */
export const approvalRequested = (db: Db, user: string, turn: string, request: string): boolean =>
  many(db, z.object({ id: z.number() }), "SELECT id FROM events WHERE user_id = ? AND turn = ? AND kind = ? AND json_extract(payload, '$.request') = ? LIMIT 1",
    [user, turn, EventKind.enum.approval_request, request]).length > 0;

/** The events of a session after `after`, oldest first, or of one of its turns. The stream sends them in this order and resumes from the last id. */
export const eventsAfter = (db: Db, user: string, session: string, after: number, turn?: string): StoredEvent[] =>
  many(db, EventRow, `SELECT id, payload FROM events WHERE user_id = ? AND session = ? AND id > ?${turn === undefined ? "" : " AND turn = ?"} ORDER BY id`,
    turn === undefined ? [user, session, after] : [user, session, after, turn])
    .map((row) => StoredEvent.parse({ id: row.id, ...(row.payload as object) }));

/** the harness conversation id that --continue resumes. Null clears it. */
export function setHarnessSession(db: Db, user: string, name: string, harnessSessionId: string | null): void {
  one(db, z.object({ id: z.uuid() }),
    `UPDATE machines SET harness_session_id = ? WHERE user_id = ? AND name = ? AND ${LIVE} RETURNING id`, [harnessSessionId, user, name]);
}

const RunningMachine = z.object({ user: z.string().min(1), name: Slug, providerSandboxId: z.string().min(1) });

/** Records the provider sandbox a machine now runs in, and marks the machine running. The machine must be live. */
export function setMachineRunning(db: Db, user: string, name: string, providerSandboxId: string): void {
  const input = RunningMachine.parse({ user, name, providerSandboxId });
  one(db, z.object({ id: z.uuid() }),
    `UPDATE machines SET state = 'running', provider_sandbox_id = ? WHERE user_id = ? AND name = ? AND ${LIVE} RETURNING id`,
    [input.providerSandboxId, input.user, input.name]);
}

/** Marks a machine's sandbox paused at the provider. The sandbox id stays, so a resume starts that same sandbox. */
export function setMachinePaused(db: Db, user: string, name: string): void {
  db.query(`UPDATE machines SET state = 'paused' WHERE user_id = ? AND name = ? AND state = 'running' AND ${LIVE}`, [user, name]);
}

/**
 * Forgets the provider sandbox a machine ran in, when the provider no longer has it. The machine stays live with no sandbox (state null, as a
 * machine that was never started), so `machines list` shows what the provider really has.
 */
export function clearMachineSandbox(db: Db, user: string, name: string): void {
  db.query(`UPDATE machines SET state = NULL, provider_sandbox_id = NULL WHERE user_id = ? AND name = ? AND ${LIVE}`, [user, name]);
}

// --- Sandbox provider connections. The key is sealed by the caller; this file never sees it in clear. ---

const timestampNow = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

/** Adds or replaces the key for one provider and name. Returns the metadata, never the key. */
export function putConnection(db: Db, user: string, provider: string, name: string, sealed: Uint8Array) {
  db.query(
    `INSERT INTO sandbox_connections (user_id, provider, name, sealed) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, provider, name) DO UPDATE SET sealed = excluded.sealed, updated_at = ${timestampNow}`,
    [user, provider, name, sealed]);
  return one(db, ProviderConnection, "SELECT provider, name, updated_at FROM sandbox_connections WHERE user_id = ? AND provider = ? AND name = ?",
    [user, provider, name]);
}

export const listConnections = (db: Db, user: string) =>
  many(db, ProviderConnection, "SELECT provider, name, updated_at FROM sandbox_connections WHERE user_id = ? ORDER BY provider, name", [user]);

/** The sealed key a machine's connection uses, or null when there is no such connection. */
export function connectionKey(db: Db, user: string, provider: string, name: string): Buffer | null {
  const [row] = many(db, SandboxKey, "SELECT sealed FROM sandbox_connections WHERE user_id = ? AND provider = ? AND name = ?", [user, provider, name]);
  return row ? Buffer.from(row.sealed) : null;
}

/** Removed only while no live machine names it. Refusing is the only way the provider's instances stay reachable by a key the service holds. */
export function removeConnection(db: Db, user: string, provider: string, name: string): void {
  db.transaction(() => {
    const [{ n }] = many(db, z.object({ n: z.number().int() }),
      `SELECT count(*) AS n FROM machines WHERE user_id = ? AND provider = ? AND connection = ? AND ${LIVE}`, [user, provider, name]);
    if (n) throw new ConflictError(`${n} sandbox(es) still run on ${name}; delete them first`);
    one(db, z.object({ name: z.string() }), "DELETE FROM sandbox_connections WHERE user_id = ? AND provider = ? AND name = ? RETURNING name", [user, provider, name]);
  });
}

// --- Subscription tokens. The value is sealed by the caller; this file never sees it in clear. ---

export function connectSubscription(db: Db, user: string, provider: string, sealed: Uint8Array, expiresAt: Date): void {
  db.query(
    `INSERT INTO subscriptions (user_id, provider, sealed, expires_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, provider) DO UPDATE SET sealed = excluded.sealed, expires_at = excluded.expires_at, created_at = ${timestampNow}`,
    [user, provider, sealed, expiresAt.toISOString()]);
}

/** The sealed login while it has not expired, or null. Opened only by the caller, for the run that needs it. */
export function subscriptionSealed(db: Db, user: string, provider: string, now: Date = new Date()): Buffer | null {
  const [row] = many(db, SubscriptionSealed, "SELECT sealed FROM subscriptions WHERE user_id = ? AND provider = ? AND expires_at > ?",
    [user, provider, now.toISOString()]);
  return row ? Buffer.from(row.sealed) : null;
}

/** The logins, without their values, for the agents screen. An expired one is listed so the screen can say so. */
export const listSubscriptions = (db: Db, user: string) =>
  many(db, SubscriptionView, "SELECT provider, expires_at FROM subscriptions WHERE user_id = ? ORDER BY provider", [user]);

/**
 * Writes back a login the sandbox refreshed, only while the stored value is still `expected` (the sealed login the refresh started from).
 * A login the user connected in the meantime is not overwritten. Returns whether the row was updated. The expiry is unchanged: the refresh
 * token is what keeps it alive.
 */
export function updateSubscriptionSealed(db: Db, user: string, provider: string, expected: Uint8Array, sealed: Uint8Array): boolean {
  const { changes } = db.run("UPDATE subscriptions SET sealed = ? WHERE user_id = ? AND provider = ? AND sealed = ?", [sealed, user, provider, expected]);
  return changes > 0;
}

// --- Tool connections. A connection is one connector's, with one account. The caller seals a key before it gets here. ---

export const listToolConnections = (db: Db, user: string) =>
  many(db, ToolConnectionListed, "SELECT id, connector, account, access, broken, created_at, expires_at, details FROM connections WHERE user_id = ? ORDER BY connector, account", [user]);

/**
 * Adds a connection, or replaces the one with the same connector and account. Returns its id. `expires_at` and `renewal` are a sign-in's
 * (the sealed token's end, and its sealed refresh token); a connection saved without them, such as a pasted token, clears them.
 */
export function saveToolConnection(db: Db, user: string, c: {
  connector: string; account: string; sealed?: Uint8Array; details?: unknown; access?: z.output<typeof ConnectionAccess>;
  expires_at?: string; renewal?: Uint8Array;
}): string {
  const { id } = one(db, z.object({ id: z.uuid() }),
    `INSERT INTO connections (id, user_id, connector, account, sealed, details, access, expires_at, renewal) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, connector, account) DO UPDATE SET sealed = excluded.sealed, details = excluded.details,
       access = excluded.access, broken = NULL, expires_at = excluded.expires_at, renewal = excluded.renewal
     RETURNING id`,
    [randomUUID(), user, ConnectorName.parse(c.connector), c.account, c.sealed ?? null,
      c.details === undefined ? null : JSON.stringify(c.details), ConnectionAccess.parse(c.access ?? "read"),
      c.expires_at ?? null, c.renewal ?? null]);
  return id;
}

/** The sign-ins of one connector whose token ends before `before` (ISO time), and that are not broken: the ones to renew. */
export const renewableToolConnections = (db: Db, user: string, connector: string, before: string) =>
  many(db, RenewableConnection,
    `SELECT id, account, sealed, details, expires_at, renewal FROM connections
     WHERE user_id = ? AND connector = ? AND broken IS NULL AND renewal IS NOT NULL AND expires_at < ? ORDER BY account`,
    [user, connector, before]);

/** The users with a sign-in of one connector that can be renewed, for the server's renewal sweep. */
export const usersWithRenewals = (db: Db, connector: string): string[] =>
  many(db, z.object({ user_id: z.string() }),
    "SELECT DISTINCT user_id FROM connections WHERE connector = ? AND renewal IS NOT NULL AND broken IS NULL", [connector]).map((r) => r.user_id);

/** One connection's sign-in as it is now, for a renewal to start from. Null when it is gone, broken, or has no renewal. */
export const renewableToolConnection = (db: Db, user: string, id: string) =>
  many(db, RenewableConnection,
    "SELECT id, account, sealed, details, expires_at, renewal FROM connections WHERE id = ? AND user_id = ? AND broken IS NULL AND renewal IS NOT NULL",
    [id, user])[0] ?? null;

/**
 * Writes a renewed sign-in back, only while the stored token is still `expected` (the one the renewal started from): a sign-in the person
 * made again in the meantime, or another renewal that won, is not overwritten. Returns whether the row was updated.
 */
export function renewToolConnection(db: Db, user: string, id: string, expected: Uint8Array, next: { sealed: Uint8Array; expires_at: string | null; renewal: Uint8Array | null }): boolean {
  const { changes } = db.run(
    "UPDATE connections SET sealed = ?, expires_at = ?, renewal = ? WHERE id = ? AND user_id = ? AND sealed = ? AND broken IS NULL",
    [next.sealed, next.expires_at, next.renewal, id, user, expected]);
  return changes > 0;
}

export function removeToolConnection(db: Db, user: string, id: string): void {
  one(db, z.object({ id: z.uuid() }), "DELETE FROM connections WHERE id = ? AND user_id = ? RETURNING id", [id, user]);
}

export function breakToolConnection(db: Db, user: string, id: string, reason: string): void {
  db.query("UPDATE connections SET broken = ? WHERE id = ? AND user_id = ?", [reason, id, user]);
}

/** The user's connections for one connector that are not broken. */
export const usableToolConnections = (db: Db, user: string, connector: string) =>
  many(db, ToolConnection, "SELECT id, account, sealed, details, access FROM connections WHERE user_id = ? AND connector = ? AND broken IS NULL ORDER BY account",
    [user, connector]);

// --- Tools (Composio). A person's Composio identity is one opaque id, made once. An enabled tool is a Composio toolkit slug. ---

/** The person's Composio user id, made on first use. */
export function ensureToolIdentity(db: Db, user: string): string {
  const Id = z.object({ composio_user_id: z.string().min(1) });
  const read = () => many(db, Id, "SELECT composio_user_id FROM composio_identities WHERE user_id = ?", [user])[0];
  const found = read();
  if (found) return found.composio_user_id;
  db.query("INSERT OR IGNORE INTO composio_identities (user_id, composio_user_id) VALUES (?, ?)", [user, randomUUID()]);
  return one(db, Id, "SELECT composio_user_id FROM composio_identities WHERE user_id = ?", [user]).composio_user_id;
}

/** The tools a person has enabled: Composio toolkit slugs, in order. */
export const enabledToolIds = (db: Db, user: string): string[] =>
  many(db, z.object({ tool: z.string() }), "SELECT tool FROM enabled_tools WHERE user_id = ? ORDER BY tool", [user]).map((row) => row.tool);

export function setToolEnabled(db: Db, user: string, tool: string, enabled: boolean): void {
  if (enabled) db.query("INSERT OR IGNORE INTO enabled_tools (user_id, tool) VALUES (?, ?)", [user, tool]);
  else db.query("DELETE FROM enabled_tools WHERE user_id = ? AND tool = ?", [user, tool]);
}

/** The Composio session a machine's box has: its id, its MCP URL, when it is estimated to end, and the toolkits it was made with. */
export interface MachineToolSession { session_id: string; mcp_url: string; expires_at: string; toolkits: string[] }
export function machineToolSession(db: Db, user: string, machine: string): MachineToolSession | null {
  const Row = z.object({
    composio_session_id: z.string().nullable(), composio_mcp_url: z.string().nullable(), composio_expires_at: z.string().nullable(), composio_toolkits: Json.nullable(),
  });
  const [row] = many(db, Row, "SELECT composio_session_id, composio_mcp_url, composio_expires_at, composio_toolkits FROM machines WHERE user_id = ? AND id = ?", [user, machine]);
  if (!row || row.composio_session_id === null || row.composio_mcp_url === null || row.composio_expires_at === null || row.composio_toolkits === null) return null;
  return { session_id: row.composio_session_id, mcp_url: row.composio_mcp_url, expires_at: row.composio_expires_at, toolkits: z.array(z.string()).parse(row.composio_toolkits) };
}

/** What the tool sync of one machine's ADE agents last did (src/composio/sweep.ts). `due` is set by a change to the enabled tools. */
export interface ToolSync {
  due: boolean;
  /** The connected toolkits the last successful sync placed, sorted. Null when none has run. */
  synced: string[] | null;
  /** Whether agentbase has an entry placed on the machine's agents. */
  placed: boolean;
  syncedAt: string | null;
  failures: number;
  /** No sync may run before this time (the backoff after a failure). */
  nextAt: string | null;
  /** The last failure, or the reason an agent was left alone. Redacted (src/ades/mcp.ts). */
  error: string | null;
  /** What a sync reports that is not a failure: an agent with no MCP support. */
  note: string | null;
}
const NO_TOOL_SYNC: ToolSync = { due: false, synced: null, placed: false, syncedAt: null, failures: 0, nextAt: null, error: null, note: null };

export function toolSyncOf(db: Db, user: string, machine: string): ToolSync {
  const Row = z.object({
    due: z.number(), synced: Json.nullable(), placed: z.number(), synced_at: Timestamp.nullable(), failures: z.number(),
    next_at: Timestamp.nullable(), error: z.string().nullable(), note: z.string().nullable(),
  });
  const [row] = many(db, Row, "SELECT due, synced, placed, synced_at, failures, next_at, error, note FROM machine_tool_syncs WHERE user_id = ? AND machine_id = ?", [user, machine]);
  if (!row) return NO_TOOL_SYNC;
  return {
    due: row.due === 1, synced: row.synced === null ? null : z.array(z.string()).parse(row.synced), placed: row.placed === 1, syncedAt: row.synced_at,
    failures: row.failures, nextAt: row.next_at, error: row.error, note: row.note,
  };
}

/** Writes the sync state of one machine: the fields given, the others as they were. */
export function saveToolSync(db: Db, user: string, machine: string, patch: Partial<ToolSync>): void {
  const next = { ...toolSyncOf(db, user, machine), ...patch };
  db.query(
    `INSERT INTO machine_tool_syncs (user_id, machine_id, due, synced, placed, synced_at, failures, next_at, error, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, machine_id) DO UPDATE SET due = excluded.due, synced = excluded.synced, placed = excluded.placed,
       synced_at = excluded.synced_at, failures = excluded.failures, next_at = excluded.next_at, error = excluded.error, note = excluded.note`,
    [user, machine, next.due ? 1 : 0, next.synced === null ? null : JSON.stringify(next.synced), next.placed ? 1 : 0, next.syncedAt, next.failures, next.nextAt, next.error, next.note],
  );
}

/** A change to the enabled tools: every machine of the user is due a sync. The sweep does the sync (src/composio/sweep.ts). */
export function requestToolSync(db: Db, user: string): void {
  db.query(
    `INSERT INTO machine_tool_syncs (user_id, machine_id, due)
     SELECT user_id, id, 1 FROM machines WHERE user_id = ? AND state IS NOT 'destroyed'
     ON CONFLICT (user_id, machine_id) DO UPDATE SET due = 1`,
    [user],
  );
}

/** The users that have machines, so the sweep covers each of them. */
export function usersWithMachines(db: Db): string[] {
  return many(db, z.object({ user_id: z.string() }), "SELECT DISTINCT user_id FROM machines WHERE state IS NOT 'destroyed'").map((r) => r.user_id);
}

export function setMachineToolSession(db: Db, user: string, machine: string, session: MachineToolSession): void {
  db.query("UPDATE machines SET composio_session_id = ?, composio_mcp_url = ?, composio_expires_at = ?, composio_toolkits = ? WHERE user_id = ? AND id = ?",
    [session.session_id, session.mcp_url, session.expires_at, JSON.stringify(session.toolkits), user, machine]);
}

// --- API tokens: the bearer tokens the API accepts. Only the SHA-256 of each is stored; see src/api/tokens.ts. ---

const ApiTokenRow = z.object({ id: z.uuid(), name: z.string(), created_at: z.string(), last_used_at: z.string().nullable(), revoked_at: z.string().nullable() });
export type ApiTokenView = z.infer<typeof ApiTokenRow>;

/**
 * Makes sure the config's token, given as its hash, is the user's "config" token. The same hash as the row already there is left alone,
 * so a revoked one stays revoked across restarts. A different hash means config.json was changed to a new token: that hash replaces the
 * old one, which is then refused, and the new one works even if the old one had been revoked.
 */
export function ensureApiToken(db: Db, user: string, tokenHash: string): void {
  const [row] = many(db, z.object({ token_hash: z.string() }), "SELECT token_hash FROM api_tokens WHERE user_id = ? AND name = 'config'", [user]);
  if (!row) db.run("INSERT INTO api_tokens (id, user_id, name, token_hash) VALUES (?, ?, 'config', ?)", [randomUUID(), user, tokenHash]);
  else if (row.token_hash !== tokenHash) db.run("UPDATE api_tokens SET token_hash = ?, revoked_at = NULL WHERE user_id = ? AND name = 'config'", [tokenHash, user]);
}

/** The user a token hash belongs to, when that token is not revoked. Records the use. */
export function apiTokenUser(db: Db, tokenHash: string): string | null {
  const [row] = many(db, z.object({ user_id: z.uuid(), id: z.uuid() }), "SELECT user_id, id FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL", [tokenHash]);
  if (!row) return null;
  db.run("UPDATE api_tokens SET last_used_at = ? WHERE id = ?", [new Date().toISOString(), row.id]);
  return row.user_id;
}

export const listApiTokens = (db: Db, user: string) =>
  many(db, ApiTokenRow, "SELECT id, name, created_at, last_used_at, revoked_at FROM api_tokens WHERE user_id = ? ORDER BY created_at", [user]);

/** Stores a new token's hash under a name. A name already in use is a conflict. */
export function createApiToken(db: Db, user: string, name: string, tokenHash: string): void {
  if (many(db, z.object({ id: z.uuid() }), "SELECT id FROM api_tokens WHERE user_id = ? AND name = ?", [user, name]).length > 0) throw new ConflictError(`a token named ${name} exists`);
  db.run("INSERT INTO api_tokens (id, user_id, name, token_hash) VALUES (?, ?, ?, ?)", [randomUUID(), user, name, tokenHash]);
}

/** Revokes a token by name. The last one that still works cannot be revoked: that would lock every client out. */
export function revokeApiToken(db: Db, user: string, name: string): void {
  const active = many(db, z.object({ name: z.string() }), "SELECT name FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL", [user]);
  if (!active.some((t) => t.name === name)) throw new NotFoundError(`no active token named ${name}`);
  if (active.length === 1) throw new ConflictError("that is the last token that works; make another before revoking it");
  db.run("UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND name = ? AND revoked_at IS NULL", [new Date().toISOString(), user, name]);
}
