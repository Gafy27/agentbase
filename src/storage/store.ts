// Postgres store for the control plane (P1.2). Every function takes a Db, so a pg Pool or PGlite both work.
// L2: every read and write below is scoped by org. Rows are parsed by the zod schemas in entities.ts.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { canonicalJson } from "../agent-spec/canonical.ts";
import { DuplicateVersionError, type AgentStore, type VersionRecord } from "../agent-spec/apply.ts";
import { PROVIDERS, type SandboxRecord } from "../agent-spec/schema.ts";
import { ProxiedProvider } from "../credentials/credentials.ts";
import { AgentSummary, ApiKey, Event, EventInput, Message, MessageText, newPlaceholder, newSecret, Org, ProviderConnection, Sandbox, Session, timestamp } from "./entities.ts";

export interface Db {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

export const PG_UNIQUE_VIOLATION = "23505";

/** The target does not exist, or belongs to another org. */
export class NotFoundError extends Error {}
/** The request is valid but the session's state forbids it (P1.3 D4, L2). */
export class ConflictError extends Error {}

export async function many<T extends z.ZodType>(db: Db, schema: T, sql: string, params: unknown[]): Promise<z.output<T>[]> {
  return z.array(schema).parse((await db.query(sql, params)).rows);
}

/** The first row. An insert or update that matched nothing means the org does not own the target. */
export async function one<T extends z.ZodType>(db: Db, schema: T, sql: string, params: unknown[]): Promise<z.output<T>> {
  const [row] = await many(db, schema, sql, params);
  if (!row) throw new NotFoundError("not found");
  return row;
}

export async function migrate(db: Db): Promise<void> {
  const ddl = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
  for (const statement of ddl.split(";\n")) if (statement.trim()) await db.query(statement);
}

// --- Orgs and API keys (D3, D5) ---

/** How every secret is kept: SHA-256 of a random value. Used for org API keys, CLI tokens and login codes (P1.4 D4). */
export const hashSecret = (text: string) => createHash("sha256").update(text).digest("hex");

export async function createOrg(db: Db, name: string): Promise<Org> {
  return one(db, Org, "INSERT INTO orgs (name) VALUES ($1) RETURNING *", [Org.shape.name.parse(name)]);
}

/** Returns the plain key. This is the only time it exists: the database keeps its prefix and hash. */
export async function createKey(db: Db, orgId: string): Promise<{ id: string; key: string }> {
  const key = newSecret();
  const { id } = await one(db, z.object({ id: z.uuid() }),
    "INSERT INTO api_keys (org_id, prefix, key_hash) VALUES ($1, $2, $3) RETURNING id",
    [orgId, key.slice(0, 8), hashSecret(key)]);
  return { id, key };
}

export async function revokeKey(db: Db, orgId: string, keyId: string): Promise<void> {
  await one(db, z.object({ id: z.uuid() }),
    "UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL RETURNING id",
    [keyId, orgId]);
}

/**
 * Who a bearer credential acts for: an org API key (a machine, D6: org only, user null), or a live CLI token (a person,
 * P1.4 D6: org and user). Null for a malformed, unknown, revoked or expired credential. A login code never matches.
 */
export async function principal(db: Db, token: string): Promise<{ org: string; user: string | null } | null> {
  const secret = ApiKey.safeParse(token);
  if (!secret.success) return null;
  const [row] = await many(db, z.object({ org: z.uuid(), user: z.uuid().nullable() }),
    `SELECT org_id AS org, NULL::uuid AS user FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL
     UNION ALL
     SELECT u.org_id AS org, u.id AS user FROM tokens t JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = $1 AND t.kind = 'cli' AND t.revoked_at IS NULL AND t.expires_at > now()`,
    [hashSecret(secret.data)]);
  return row ?? null;
}

export async function authenticate(db: Db, token: string): Promise<string | null> {
  return (await principal(db, token))?.org ?? null;
}

// --- Subscription tokens (P3.3 D1 as amended, D2). The value is sealed by the caller; this file never sees it in clear. ---

const Sealed = z.custom<Uint8Array>((v) => v instanceof Uint8Array);

export async function connectSubscription(db: Db, userId: string, provider: string, sealed: Buffer, expiresAt: Date): Promise<void> {
  await db.query(
    `INSERT INTO subscriptions (user_id, provider, sealed, expires_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, provider) DO UPDATE SET sealed = excluded.sealed, expires_at = excluded.expires_at, created_at = now()`,
    [userId, provider, sealed, expiresAt]);
}

/** Whether the person has a live subscription for the provider. Only the model proxy opens the token (P10.1 L5). */
export async function hasSubscription(db: Db, userId: string | null, provider: ProxiedProvider): Promise<boolean> {
  if (!userId) return false;
  return (await many(db, z.object({ ok: z.literal(1) }),
    "SELECT 1 AS ok FROM subscriptions WHERE user_id = $1 AND provider = $2 AND expires_at > now()", [userId, provider])).length > 0;
}

// --- The model proxy's placeholders and usage rows (P10.1 D3, D8, D10) ---

/** Returns the placeholder for one running message. This is the only time it exists in the clear: the database keeps its hash. */
export async function mintPlaceholder(db: Db, messageId: string, userId: string, provider: ProxiedProvider): Promise<string> {
  const placeholder = newPlaceholder();
  await db.query("INSERT INTO model_tokens (token_hash, message_id, user_id, provider) VALUES ($1, $2, $3, $4)", [hashSecret(placeholder), messageId, userId, provider]);
  return placeholder;
}

export const ModelCaller = z.object({ message_id: z.uuid(), user_id: z.uuid(), provider: ProxiedProvider, sealed: Sealed.nullable() });
export type ModelCaller = z.infer<typeof ModelCaller>;

/**
 * Who a placeholder pays for, while its message and its session are running (L2, L6): the rows are read on every request, so
 * a finished turn, a stop, or a replaced or expired subscription takes effect on the next one. `sealed` is null when the payer
 * has no live subscription. Null for an unknown placeholder or one whose turn is over.
 */
export async function modelCaller(db: Db, placeholder: string): Promise<ModelCaller | null> {
  const [row] = await many(db, ModelCaller,
    `SELECT t.message_id, t.user_id, t.provider, sub.sealed
     FROM model_tokens t
       JOIN messages m ON m.id = t.message_id AND m.state = 'running'
       JOIN sessions s ON s.id = m.session_id AND s.status = 'running'
       LEFT JOIN subscriptions sub ON sub.user_id = t.user_id AND sub.provider = t.provider AND sub.expires_at > now()
     WHERE t.token_hash = $1`, [hashSecret(placeholder)]);
  return row ?? null;
}

export const ModelUsage = z.object({
  message_id: z.uuid(), provider: ProxiedProvider, route: z.string(), status: z.number().int(),
  ttfb_ms: z.number().int().nullable(), total_ms: z.number().int(), bytes_in: z.number().int(), bytes_out: z.number().int(),
});
export type ModelUsage = z.infer<typeof ModelUsage>;

export async function recordModelUsage(db: Db, u: ModelUsage): Promise<void> {
  await db.query(
    "INSERT INTO model_usage (message_id, provider, route, status, ttfb_ms, total_ms, bytes_in, bytes_out) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [u.message_id, u.provider, u.route, u.status, u.ttfb_ms, u.total_ms, u.bytes_in, u.bytes_out]);
}

// --- Sandbox provider connections (P8.1). The key is sealed by the caller; this file never sees it in clear. ---

const ConnectionKey = z.object({ sealed: Sealed });

/** D2: adds or replaces the org's key for one provider and name. Returns the metadata, never the key. */
export async function putConnection(db: Db, org: string, provider: string, name: string, sealed: Buffer): Promise<ProviderConnection> {
  return one(db, ProviderConnection,
    `INSERT INTO sandbox_connections (org_id, provider, name, sealed) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, provider, name) DO UPDATE SET sealed = excluded.sealed, updated_at = now()
     RETURNING provider, name, created_at, updated_at`, [org, provider, name, sealed]);
}

export const listConnections = (db: Db, org: string): Promise<ProviderConnection[]> =>
  many(db, ProviderConnection,
    "SELECT provider, name, created_at, updated_at FROM sandbox_connections WHERE org_id = $1 ORDER BY provider, name", [org]);

/** The sealed key a machine's connection uses, or null when the org has no such connection (P8.1 D5). */
export async function connectionKey(db: Db, org: string, provider: string, name: string): Promise<Buffer | null> {
  const [row] = await many(db, ConnectionKey,
    "SELECT sealed FROM sandbox_connections WHERE org_id = $1 AND provider = $2 AND name = $3", [org, provider, name]);
  return row ? Buffer.from(row.sealed) : null;
}

/** Every connection in every org, for the reconciler. The keys are not read here. */
export const allConnections = (db: Db) =>
  many(db, z.object({ org: z.uuid(), provider: z.enum(PROVIDERS), name: z.string() }),
    "SELECT org_id AS org, provider, name FROM sandbox_connections", []);

/**
 * D6: removed only while no machine that is not destroyed still names it. Refusing is the only way the provider's
 * instances stay reachable by a key the service still holds.
 */
export async function removeConnection(db: Db, org: string, provider: string, name: string): Promise<void> {
  const [gone] = await many(db, z.object({ name: z.string() }),
    `DELETE FROM sandbox_connections c WHERE c.org_id = $1 AND c.provider = $2 AND c.name = $3
       AND NOT EXISTS (SELECT 1 FROM machines m WHERE m.org_id = c.org_id AND m.provider = c.provider AND m.connection = c.name
                       AND m.state IS DISTINCT FROM 'destroyed')
     RETURNING c.name`, [org, provider, name]);
  if (gone) return;
  const [live] = await many(db, z.object({ n: z.number().int() }),
    `SELECT count(*)::int AS n FROM machines WHERE org_id = $1 AND provider = $2 AND connection = $3 AND state IS DISTINCT FROM 'destroyed'`,
    [org, provider, name]);
  if (live?.n) throw new ConflictError(`${live.n} sandbox(es) still run on ${name}; delete them first`);
  throw new NotFoundError("not found");
}

// --- Agents and versions: the AgentStore that P1.1's apply service asks for ---

// Postgres does not keep JSONB byte order, so the canonical text is rebuilt from the parsed value.
const VersionRow = z.object({
  org: z.string(),
  agent: z.string(),
  number: z.number().int(),
  versionId: z.string(),
  canonical: z.unknown().transform(canonicalJson),
  yaml: z.string(),
  createdAt: timestamp,
}) satisfies z.ZodType<VersionRecord, unknown>;

export function pgAgentStore(db: Db): AgentStore {
  return {
    async findVersion(org, agent, versionId) {
      const [row] = await many(db, VersionRow,
        `SELECT a.org_id AS org, a.name AS agent, v.number, v.version_id AS "versionId", v.canonical, v.yaml, v.created_at AS "createdAt"
         FROM agent_versions v JOIN agents a ON a.id = v.agent_id
         WHERE a.org_id = $1 AND a.name = $2 AND v.version_id = $3`, [org, agent, versionId]);
      return row ?? null;
    },

    async latestNumber(org, agent) {
      const row = await one(db, z.object({ n: z.number().int() }),
        `SELECT coalesce(max(v.number), 0)::int AS n
         FROM agent_versions v JOIN agents a ON a.id = v.agent_id WHERE a.org_id = $1 AND a.name = $2`, [org, agent]);
      return row.n;
    },

    async findSandbox(org, id) {
      const [row] = await many(db, Sandbox, `${SANDBOX_SELECT} AND m.name = $2`, [org, id]);
      return row ?? null;
    },

    async insertVersion(r) {
      try {
        await db.query(
          `WITH a AS (
             INSERT INTO agents (org_id, name) VALUES ($1, $2)
             ON CONFLICT (org_id, name) DO UPDATE SET name = excluded.name RETURNING id)
           INSERT INTO agent_versions (agent_id, number, version_id, canonical, yaml, created_at)
           SELECT id, $3::int, $4::text, $5::jsonb, $6::text, $7::timestamptz FROM a`,
          [r.org, r.agent, r.number, r.versionId, r.canonical, r.yaml, r.createdAt]);
      } catch (err) {
        if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new DuplicateVersionError((err as Error).message);
        throw err;
      }
    },
  };
}

// --- Named sandboxes (P5.1). A record is a machines row with a name; its sessions point at it through sessions.machine_id ---

const SANDBOX_SELECT = `SELECT m.name AS id, m.provider, m.cpu, m.memory_gib, m.image, m.timeout_minutes, m.connection, m.state,
  (SELECT count(*)::int FROM sessions s WHERE s.machine_id = m.id AND s.status IN ('running', 'idle')) AS active_sessions
  FROM machines m WHERE m.org_id = $1 AND m.name IS NOT NULL AND m.state IS DISTINCT FROM 'destroyed'`;

export const listSandboxes = (db: Db, org: string): Promise<Sandbox[]> => many(db, Sandbox, `${SANDBOX_SELECT} ORDER BY m.name`, [org]);

export const getSandbox = (db: Db, org: string, id: string): Promise<Sandbox> =>
  one(db, Sandbox, `${SANDBOX_SELECT} AND m.name = $2`, [org, id]);

const SIZE_KEYS = ["provider", "cpu", "memory_gib", "image", "timeout_minutes", "connection"] as const;

/** P5.1 D7: creating the same record again is not an error; the same id with other settings is a conflict. */
export async function createSandbox(db: Db, org: string, id: string, record: SandboxRecord): Promise<{ sandbox: Sandbox; created: boolean }> {
  const [fresh] = await many(db, z.object({ id: z.uuid() }),
    `INSERT INTO machines (org_id, name, provider, cpu, memory_gib, image, timeout_minutes, connection) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (org_id, name) WHERE name IS NOT NULL AND state IS DISTINCT FROM 'destroyed' DO NOTHING RETURNING id`,
    [org, id, record.provider, record.cpu, record.memory_gib, record.image, record.timeout_minutes, record.connection]);
  const sandbox = await getSandbox(db, org, id);
  if (fresh) return { sandbox, created: true };
  if (SIZE_KEYS.some((key) => sandbox[key] !== record[key])) throw new ConflictError(`sandbox ${id} exists with other settings`);
  return { sandbox, created: false };
}

/** P5.1 D7: refused while any session on the record is running or idle. The worker destroys the instance after this. */
export async function deleteSandbox(db: Db, org: string, id: string): Promise<void> {
  const [gone] = await many(db, z.object({ id: z.uuid() }),
    `UPDATE machines m SET state = 'destroyed'
     WHERE m.org_id = $1 AND m.name = $2 AND m.state IS DISTINCT FROM 'destroyed'
       AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.machine_id = m.id AND s.status IN ('running', 'idle'))
     RETURNING m.id`, [org, id]);
  if (!gone) throw new ConflictError(`${(await getSandbox(db, org, id)).active_sessions} session(s) on ${id} are running or idle`);
}

// --- Sessions, messages and events ---

export const getSession = (db: Db, org: string, id: string): Promise<Session> =>
  one(db, Session, "SELECT * FROM sessions WHERE id = $2 AND org_id = $1", [org, id]);

/** The latest version of each agent, by name. */
export function listAgents(db: Db, org: string): Promise<AgentSummary[]> {
  return many(db, AgentSummary,
    `SELECT DISTINCT ON (a.name) a.name, v.number AS version, v.version_id
     FROM agent_versions v JOIN agents a ON a.id = v.agent_id WHERE a.org_id = $1 ORDER BY a.name, v.number DESC`, [org]);
}

/** P1.3 D5, L2: a session that is not running or idle stays as it is. Stopping twice is not an error. */
export async function stopSession(db: Db, org: string, id: string): Promise<Session> {
  const [stopped] = await many(db, Session,
    "UPDATE sessions SET status = 'stopped' WHERE id = $2 AND org_id = $1 AND status IN ('running', 'idle') RETURNING *", [org, id]);
  if (!stopped) return getSession(db, org, id);
  await appendEvent(db, org, id, { kind: "session_status", payload: { status: stopped.status } });
  return stopped;
}

/** The user's message becomes an event and the session is running (P1.3 D3). */
async function announceMessage(db: Db, org: string, sessionId: string, message: Pick<Message, "id" | "text">): Promise<void> {
  await appendEvent(db, org, sessionId, { kind: "message", message_id: message.id, payload: { author: "user", text: message.text } });
  await appendEvent(db, org, sessionId, { kind: "session_status", payload: { status: "running" } });
}

/**
 * Starts a running session on an agent's latest version (`agent`) or on one exact version (`version_id`), with its first
 * message. One statement, so a session never exists without its message. A repeated idempotency key returns the first session.
 */
export async function createSession(
  db: Db, org: string, target: { agent: string } | { version_id: string }, text: string, key?: string, user: string | null = null,
): Promise<Session> {
  const [created] = await many(db, Session.extend({ message_id: z.uuid() }),
    `WITH v AS (
       SELECT v.id FROM agent_versions v JOIN agents a ON a.id = v.agent_id
       WHERE a.org_id = $1 AND (a.name = $2::text OR v.version_id = $3::text) ORDER BY v.number DESC LIMIT 1),
     s AS (
       INSERT INTO sessions (org_id, agent_version_id, status, idempotency_key, user_id)
       SELECT $1, id, 'running', $4, $6::uuid FROM v ON CONFLICT (org_id, idempotency_key) DO NOTHING RETURNING *),
     m AS (INSERT INTO messages (session_id, author, text) SELECT id, 'user', $5 FROM s RETURNING id)
     SELECT s.*, m.id AS message_id FROM s, m`,
    [org, "agent" in target ? target.agent : null, "version_id" in target ? target.version_id : null, key ?? null, MessageText.parse(text), user]);
  if (!created) {
    const [first] = await many(db, Session, "SELECT * FROM sessions WHERE org_id = $1 AND idempotency_key = $2", [org, key ?? null]);
    if (first) return first;
    throw new NotFoundError("agent not found");
  }
  await announceMessage(db, org, created.id, { id: created.message_id, text });
  return created;
}

/** P1.3 D4: only an idle session takes a message. A repeated idempotency key returns the first message. */
export async function sendMessage(db: Db, org: string, sessionId: string, text: string, key?: string): Promise<Message> {
  const body = MessageText.parse(text);
  const [first] = key ? await many(db, Message,
    "SELECT m.* FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.org_id = $1 AND s.id = $2 AND m.idempotency_key = $3",
    [org, sessionId, key]) : [];
  if (first) return first;

  const [message] = await many(db, Message,
    `WITH s AS (UPDATE sessions SET status = 'running' WHERE id = $2 AND org_id = $1 AND status = 'idle' RETURNING id)
     INSERT INTO messages (session_id, author, text, idempotency_key) SELECT id, 'user', $3, $4 FROM s RETURNING *`,
    [org, sessionId, body, key ?? null]);
  if (!message) throw new ConflictError(`session is ${(await getSession(db, org, sessionId)).status}`);
  await announceMessage(db, org, sessionId, message);
  return message;
}

/** D4: the next sequence number is taken and the event written in one statement, so there are no gaps or duplicates. */
export async function appendEvent(db: Db, org: string, sessionId: string, input: EventInput): Promise<Event> {
  const e = EventInput.parse(input);
  return one(db, Event,
    `WITH s AS (UPDATE sessions SET last_seq = last_seq + 1 WHERE id = $2 AND org_id = $1 RETURNING id, last_seq)
     INSERT INTO events (session_id, seq, message_id, kind, payload, raw, log_end)
     SELECT id, last_seq, $3::uuid, $4::text, $5::jsonb, $6::text, $7::int FROM s RETURNING *`,
    [org, sessionId, e.message_id, e.kind, JSON.stringify(e.payload), e.raw, e.log_end]);
}

/**
 * Appends events in the order given, in one statement, so a batch costs one round trip however long it is. The sequence
 * numbers are consecutive, as with appendEvent.
 */
export async function appendEvents(db: Db, org: string, sessionId: string, inputs: EventInput[]): Promise<void> {
  if (inputs.length === 0) return;
  const es = inputs.map((input) => EventInput.parse(input));
  const stored = await many(db, z.object({ seq: z.number().int() }),
    `WITH s AS (UPDATE sessions SET last_seq = last_seq + $3::int WHERE id = $2 AND org_id = $1 RETURNING last_seq)
     INSERT INTO events (session_id, seq, message_id, kind, payload, raw, log_end)
     SELECT $2::uuid, s.last_seq - $3::int + t.n, t.message_id, t.kind, t.payload, t.raw, t.log_end
     FROM s CROSS JOIN unnest($4::uuid[], $5::text[], $6::jsonb[], $7::text[], $8::int[])
       WITH ORDINALITY AS t(message_id, kind, payload, raw, log_end, n)
     RETURNING seq`,
    [org, sessionId, es.length, es.map((e) => e.message_id), es.map((e) => e.kind), es.map((e) => JSON.stringify(e.payload)),
      es.map((e) => e.raw), es.map((e) => e.log_end)]);
  // An update that matched nothing means the org does not own the session: then nothing was stored either.
  if (stored.length !== es.length) throw new NotFoundError("not found");
}

/** Events after `afterSeq`, in order. This is the replay behind SSE resume (P1.3). */
export function listEvents(db: Db, org: string, sessionId: string, afterSeq = 0): Promise<Event[]> {
  return many(db, Event,
    `SELECT e.* FROM events e JOIN sessions s ON s.id = e.session_id
     WHERE s.id = $2 AND s.org_id = $1 AND e.seq > $3 ORDER BY e.seq`, [org, sessionId, afterSeq]);
}
