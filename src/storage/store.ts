// Postgres store for the control plane (P1.2). Every function takes a Db, so a pg Pool or PGlite both work.
// L2: every read and write below is scoped by org. Rows are parsed by the zod schemas in entities.ts.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { PROVIDERS, type Provider, type SandboxRecord } from "../sandbox/record.ts";
import { ModelProvider, ProxiedProvider } from "../credentials/credentials.ts";
import {
  ApiKey, AuditView, ConnectionAccess, ConnectorName, DEFAULT_KEY_DAYS, Email, Event, EventInput, InviteView, KeyDays, KeyView, MemberView,
  BotRow, BotView, Message, MessageText, ModelKeyView, ModelView, newPlaceholder, newSecret, Org, ProviderConnection, Role, Sandbox, Session, SessionListing, timestamp, ToolConnectionView,
} from "./entities.ts";

export interface Db {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

export const PG_UNIQUE_VIOLATION = "23505";

/** The target does not exist, or belongs to another org. */
export class NotFoundError extends Error {}
/** The request is valid but the session's state forbids it (P1.3 D4, L2). */
export class ConflictError extends Error {}
/** The caller is known but its role, or its kind (a key or a person), may not do this (P9.1 D2, D4). */
export class ForbiddenError extends Error {}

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
/**
 * Who a request acts for (P9.1 L1). `user` is the person it acts as: a token's person, or a key's creator (null for a key
 * made by the operator). `role` is that person's role in `org` now, or null when they have no active membership there.
 */
export interface Who {
  org: string;
  user: string | null;
  role: Role | null;
  via: "token" | "key";
  /** The CLI token's id, which org switch changes. Null for a key, which belongs to one org. */
  tokenId: string | null;
}

/** P9.1 D4: a key is made by a person, for an org they belong to, and expires. Returns the plain key once. */
export async function createKey(db: Db, orgId: string, creator: string | null, days: number = DEFAULT_KEY_DAYS): Promise<{ id: string; key: string; expires_at: string }> {
  const key = newSecret();
  const { id, expires_at } = await one(db, z.object({ id: z.uuid(), expires_at: timestamp }),
    `INSERT INTO api_keys (org_id, user_id, prefix, key_hash, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5::int))
     RETURNING id, expires_at`,
    [orgId, creator, key.slice(0, 8), hashSecret(key), KeyDays.parse(days)]);
  return { id, key, expires_at };
}

/** P9.1 D4: a person revokes their own keys; an owner or admin revokes any key in the org. Anyone else gets not found. */
export async function revokeKey(db: Db, org: string, keyId: string, who: Pick<Who, "user" | "role">): Promise<void> {
  const manager = who.role === "owner" || who.role === "admin";
  await one(db, z.object({ id: z.uuid() }),
    `UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL
       AND ($3::boolean OR user_id = $4::uuid) RETURNING id`,
    [keyId, org, manager, who.user]);
}

export const listKeys = (db: Db, org: string, user: string): Promise<z.output<typeof KeyView>[]> =>
  many(db, KeyView, `SELECT id, prefix, created_at, expires_at, last_used_at, revoked_at FROM api_keys
    WHERE org_id = $1 AND user_id = $2 ORDER BY created_at DESC`, [org, user]);

/**
 * Who a bearer credential acts for. A key acts as its creator, while that person is an active member (P9.1 D4). A CLI token
 * acts as its person in the org the token works in (Q53), and only while that membership is active (L1). Null for a
 * malformed, unknown, revoked or expired credential. A login code never matches.
 */
export async function principal(db: Db, token: string): Promise<Who | null> {
  const secret = ApiKey.safeParse(token);
  if (!secret.success) return null;
  const hash = hashSecret(secret.data);
  const [row] = await many(db, z.object({
    org: z.uuid(), user: z.uuid().nullable(), role: Role.nullable(), via: z.enum(["token", "key"]), tokenId: z.uuid().nullable(),
  }),
    `SELECT k.org_id AS org, k.user_id AS "user", m.role, 'key' AS via, NULL::uuid AS "tokenId"
     FROM api_keys k LEFT JOIN memberships m ON m.org_id = k.org_id AND m.user_id = k.user_id AND m.status = 'active'
     WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND k.expires_at > now()
     UNION ALL
     SELECT t.org_id AS org, t.user_id AS "user", m.role, 'token' AS via, t.id AS "tokenId"
     FROM tokens t JOIN memberships m ON m.user_id = t.user_id AND m.org_id = t.org_id AND m.status = 'active'
     WHERE t.token_hash = $1 AND t.kind = 'cli' AND t.revoked_at IS NULL AND t.expires_at > now()`,
    [hash]);
  if (row?.via === "key") await db.query("UPDATE api_keys SET last_used_at = now() WHERE key_hash = $1", [hash]);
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

/**
 * What could pay for a turn in this org (P9.1 D3): the sender's live subscription, which counts only while the sender is an
 * active member (D6), and whether the org has its own key for the provider. Only the model proxy opens either (P10.1 L5).
 */
export async function payers(db: Db, org: string, userId: string | null, provider: ProxiedProvider): Promise<{ subscription: boolean; api_key: boolean }> {
  return one(db, z.object({ subscription: z.boolean(), api_key: z.boolean() }),
    `SELECT EXISTS (SELECT 1 FROM subscriptions sub JOIN memberships m ON m.user_id = sub.user_id AND m.org_id = $1 AND m.status = 'active'
                    WHERE sub.user_id = $2::uuid AND sub.provider = $3 AND sub.expires_at > now()) AS subscription,
            EXISTS (SELECT 1 FROM model_keys WHERE org_id = $1 AND provider = $3) AS api_key`,
    [org, userId, provider]);
}

// --- Placeholders (P10.1 D3, D8; P12.1 D3, D8) and what a placeholder's turn may use ---

/**
 * Returns the placeholder for one running message on one connector. This is the only time it exists in the clear: the database
 * keeps its hash. A tool's placeholder names its connection and the scope its token is minted with (D6); the model's names neither.
 */
export async function mintPlaceholder(db: Db, messageId: string, userId: string | null, connector: string,
  connection: string | null = null, scope: unknown = null): Promise<string> {
  const placeholder = newPlaceholder();
  await db.query("INSERT INTO model_tokens (token_hash, message_id, user_id, connector, connection_id, scope) VALUES ($1, $2, $3, $4, $5, $6::jsonb)",
    [hashSecret(placeholder), messageId, userId, connector, connection, scope && JSON.stringify(scope)]);
  return placeholder;
}

/**
 * What a placeholder's turn may use: the model's credentials (the sender's subscription and the org's key, P9.1 D3), or a tool
 * connection and the scope its token is minted with. Every field is read on every request (L2, L6), so a finished turn, a stop,
 * a removed member, or a removed connection takes effect on the next request.
 */
export const Caller = z.object({
  message_id: z.uuid(), org_id: z.uuid(), user_id: z.uuid().nullable(), connector: ConnectorName,
  connection_id: z.uuid().nullable(), connection_sealed: Sealed.nullable(), details: z.unknown(), scope: z.unknown(),
  subscription: Sealed.nullable(), api_key: Sealed.nullable(),
});
export type Caller = z.infer<typeof Caller>;

/** Null for an unknown placeholder, or one whose turn is over. A connection that is broken or whose member was removed reads as null too. */
export async function placeholderCaller(db: Db, placeholder: string): Promise<Caller | null> {
  const [row] = await many(db, Caller,
    `SELECT t.message_id, s.org_id, t.user_id, t.connector, t.connection_id, c.sealed AS connection_sealed, c.details, t.scope,
            sub.sealed AS subscription, mk.sealed AS api_key
     FROM model_tokens t
       JOIN messages m ON m.id = t.message_id AND m.state = 'running'
       JOIN sessions s ON s.id = m.session_id AND s.status = 'running'
       LEFT JOIN connections c ON c.id = t.connection_id AND c.broken IS NULL
         AND (c.user_id IS NULL OR (c.user_id = t.user_id AND EXISTS (SELECT 1 FROM memberships ms WHERE ms.user_id = c.user_id AND ms.org_id = s.org_id AND ms.status = 'active')))
       LEFT JOIN subscriptions sub ON sub.user_id = t.user_id AND sub.provider = t.connector AND sub.expires_at > now()
         AND EXISTS (SELECT 1 FROM memberships ms WHERE ms.user_id = t.user_id AND ms.org_id = s.org_id AND ms.status = 'active')
       LEFT JOIN model_keys mk ON mk.org_id = s.org_id AND mk.provider = t.connector
     WHERE t.token_hash = $1`, [hashSecret(placeholder)]);
  return row ?? null;
}

export const ModelUsage = z.object({
  message_id: z.uuid(), provider: ConnectorName, route: z.string(), status: z.number().int(),
  ttfb_ms: z.number().int().nullable(), total_ms: z.number().int(), bytes_in: z.number().int(), bytes_out: z.number().int(),
});
export type ModelUsage = z.infer<typeof ModelUsage>;

export async function recordModelUsage(db: Db, u: ModelUsage): Promise<void> {
  await db.query(
    "INSERT INTO model_usage (message_id, provider, route, status, ttfb_ms, total_ms, bytes_in, bytes_out) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [u.message_id, u.provider, u.route, u.status, u.ttfb_ms, u.total_ms, u.bytes_in, u.bytes_out]);
}

// --- Tool connections (P12.1 D4, D5, D9, D11). A connection is one person's (user_id set) or the org's (user_id null). The caller
// seals a key before it gets here; no token is ever stored.

export const ConnectorUsage = z.object({
  message_id: z.uuid(), connector: ConnectorName, operation: z.string(), resource: z.string().nullable(), status: z.number().int(),
  ttfb_ms: z.number().int().nullable(), total_ms: z.number().int(), bytes_in: z.number().int(), bytes_out: z.number().int(),
});
export type ConnectorUsage = z.infer<typeof ConnectorUsage>;

export async function recordConnectorUsage(db: Db, u: ConnectorUsage): Promise<void> {
  await db.query(
    "INSERT INTO connector_usage (message_id, connector, operation, resource, status, ttfb_ms, total_ms, bytes_in, bytes_out) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    [u.message_id, u.connector, u.operation, u.resource, u.status, u.ttfb_ms, u.total_ms, u.bytes_in, u.bytes_out]);
}


const CONNECTION_VIEW = `SELECT id, connector, CASE WHEN user_id IS NULL THEN 'org' ELSE 'personal' END AS scope, account, access,
  coalesce(jsonb_array_length(details -> 'repositories'), 0)::int AS repository_count, details ->> 'host' AS host, broken, created_at FROM connections`;

/** The person's own connections and the org's. Another person's personal connection is never listed (D4). */
export const listToolConnections = (db: Db, org: string, user: string | null) =>
  many(db, ToolConnectionView, `${CONNECTION_VIEW} WHERE org_id = $1 AND (user_id IS NULL OR user_id = $2::uuid) ORDER BY connector, scope, account`, [org, user]);

/** Who owns a connection (null for the org) and its connector. A connection the org does not have is not found. */
export const toolConnectionOwner = (db: Db, org: string, id: string) =>
  one(db, z.object({ user_id: z.uuid().nullable(), connector: ConnectorName }), "SELECT user_id, connector FROM connections WHERE id = $1 AND org_id = $2", [id, org]);

/** Adds a connection, or replaces the one with the same owner, connector and account. Returns its id. */
export async function saveToolConnection(db: Db, org: string, owner: string | null, c: {
  connector: string; account: string; sealed?: Buffer; details?: unknown; access?: ConnectionAccess;
}): Promise<string> {
  const values = [org, owner, c.connector, c.account, c.sealed ?? null, c.details === undefined ? null : JSON.stringify(c.details), c.access ?? "read"];
  const [updated] = await many(db, z.object({ id: z.uuid() }),
    `UPDATE connections SET sealed = $5, details = $6::jsonb, access = $7, broken = NULL
     WHERE org_id = $1 AND user_id IS NOT DISTINCT FROM $2::uuid AND connector = $3 AND account = $4 RETURNING id`, values);
  if (updated) return updated.id;
  const [added] = await many(db, z.object({ id: z.uuid() }),
    "INSERT INTO connections (org_id, user_id, connector, account, sealed, details, access) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING id", values);
  return added!.id;
}

/** Removes a connection. A running turn's placeholder loses it, so its next request is refused (D11). */
export async function removeToolConnection(db: Db, org: string, id: string): Promise<void> {
  await db.query("UPDATE model_tokens SET connection_id = NULL WHERE connection_id = $1", [id]);
  await one(db, z.object({ id: z.uuid() }), "DELETE FROM connections WHERE id = $1 AND org_id = $2 RETURNING id", [id, org]);
}

export const breakToolConnection = (db: Db, id: string, reason: string) =>
  db.query("UPDATE connections SET broken = $2 WHERE id = $1", [id, reason]);

/** A connection a turn may use (D4, D5, D9, L6): one connector's, not broken, and a person's only for that person in a sandbox that is not shared. */
export const ToolConnection = z.object({
  id: z.uuid(), user_id: z.uuid().nullable(), account: z.string(), sealed: Sealed.nullable(), details: z.unknown(), access: ConnectionAccess,
});
export type ToolConnection = z.infer<typeof ToolConnection>;

/** The sender's own personal connection first, then the org's (D4). A removed member's personal connection is not listed. */
export const usableToolConnections = (db: Db, org: string, user: string | null, connector: string, shared: boolean) =>
  many(db, ToolConnection, `SELECT c.id, c.user_id, c.account, c.sealed, c.details, c.access FROM connections c
    WHERE c.org_id = $1 AND c.connector = $2 AND c.broken IS NULL
      AND (c.user_id IS NULL OR (NOT $4::boolean AND c.user_id = $3::uuid AND EXISTS (
        SELECT 1 FROM memberships ms WHERE ms.user_id = c.user_id AND ms.org_id = c.org_id AND ms.status = 'active')))
    ORDER BY c.user_id IS NULL, c.account`, [org, connector, user, shared]);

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
  if (gone) {
    if (provider === "device") await db.query("DELETE FROM devices WHERE org_id = $1 AND name = $2", [org, name]); // P16.1 D2: its commands go with it
    return;
  }
  const [live] = await many(db, z.object({ n: z.number().int() }),
    `SELECT count(*)::int AS n FROM machines WHERE org_id = $1 AND provider = $2 AND connection = $3 AND state IS DISTINCT FROM 'destroyed'`,
    [org, provider, name]);
  if (live?.n) throw new ConflictError(`${live.n} sandbox(es) still run on ${name}; delete them first`);
  throw new NotFoundError("not found");
}

// --- Orgs and members (P9.1 D1, D2, D6). Every change to access is written to the audit log (D8). ---

/** Who acts in a membership change: a person and their role now. Null for the operator, who acts outside any org. */
export type Actor = Pick<Who, "user" | "role"> | null;

/** D8: one line of the audit log. `detail` holds ids, roles and reasons only; callers never pass a secret. */
export async function audit(db: Db, org: string, actor: string | null, action: string, target: string | null = null, detail: Record<string, unknown> = {}): Promise<void> {
  await db.query("INSERT INTO audit_log (org_id, actor, action, target, detail) VALUES ($1, $2, $3, $4, $5::jsonb)",
    [org, actor, action, target, JSON.stringify(detail)]);
}

export const listAudit = (db: Db, org: string) => many(db, AuditView,
  "SELECT id, actor, action, target, detail, created_at FROM audit_log WHERE org_id = $1 ORDER BY created_at DESC LIMIT 200", [org]);

/** D1: a person creates an org and is its owner, in one statement. Org names are unique across the service. */
export async function createOrgFor(db: Db, user: string, name: string): Promise<Org> {
  try {
    const org = await one(db, Org, `WITH o AS (INSERT INTO orgs (name) VALUES ($2::text) RETURNING *),
       m AS (INSERT INTO memberships (org_id, user_id, role) SELECT o.id, $1::uuid, 'owner' FROM o RETURNING org_id)
       SELECT * FROM o`, [user, Org.shape.name.parse(name)]);
    await audit(db, org.id, user, "org.create", org.id);
    return org;
  } catch (err) {
    if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new ConflictError(`an org named ${name} already exists`);
    throw err;
  }
}

/** The orgs a person is an active member of, with their role in each. */
export const listOrgs = (db: Db, user: string) => many(db, z.object({ org_id: z.uuid(), name: z.string(), role: Role }),
  "SELECT m.org_id, o.name, m.role FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1 AND m.status = 'active' ORDER BY o.name", [user]);

/** Q53: the CLI token works in another org the person is an active member of. Keys never switch; each belongs to one org. */
export async function switchOrg(db: Db, tokenId: string, user: string, org: string): Promise<void> {
  await one(db, z.object({ id: z.uuid() }),
    `UPDATE tokens t SET org_id = $3 WHERE t.id = $1 AND t.user_id = $2 AND t.kind = 'cli' AND t.revoked_at IS NULL
       AND EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = $3 AND m.user_id = $2 AND m.status = 'active') RETURNING t.id`,
    [tokenId, user, org]);
  await audit(db, org, user, "org.switch", tokenId);
}

export const listMembers = (db: Db, org: string) => many(db, MemberView,
  `SELECT m.user_id, u.email, m.role, m.joined_at FROM memberships m JOIN users u ON u.id = m.user_id
   WHERE m.org_id = $1 AND m.status = 'active' ORDER BY m.joined_at`, [org]);

const targetRole = async (db: Db, org: string, user: string): Promise<Role> =>
  (await one(db, z.object({ role: Role }),
    "SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2 AND status = 'active'", [org, user])).role;

/** L4: true when the person is the org's only active owner. Removing or demoting them would leave the org without one. */
async function isLastOwner(db: Db, org: string, user: string): Promise<boolean> {
  return (await one(db, z.object({ last: z.boolean() }),
    `SELECT EXISTS (SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2 AND role = 'owner' AND status = 'active')
       AND (SELECT count(*) FROM memberships WHERE org_id = $1 AND role = 'owner' AND status = 'active') = 1 AS last`,
    [org, user])).last;
}

/** D2: only an owner changes a role. The last owner cannot be demoted (L4). */
export async function changeRole(db: Db, org: string, actor: Actor, user: string, role: Role): Promise<void> {
  if (actor?.role !== "owner") throw new ForbiddenError("changing a role needs the owner role");
  const current = await targetRole(db, org, user);
  if (current === role) return;
  if (current === "owner" && (await isLastOwner(db, org, user))) throw new ConflictError("an org keeps at least one owner: promote another person first");
  await db.query("UPDATE memberships SET role = $3 WHERE org_id = $1 AND user_id = $2 AND status = 'active'", [org, user, role]);
  await audit(db, org, actor.user, "member.role", user, { from: current, to: role });
}

/**
 * D2, D6: an owner removes anyone; an admin removes members; anyone may leave. The membership is kept as removed. The person's keys
 * here and their invites are revoked, and their running sessions are stopped, which cancels a running turn (G4).
 */
export async function removeMember(db: Db, org: string, actor: Actor, user: string): Promise<void> {
  const leaving = actor?.user === user;
  const target = await targetRole(db, org, user);
  const allowed = leaving || actor?.role === "owner" || (actor?.role === "admin" && target === "member");
  if (!allowed) throw new ForbiddenError(actor?.role === "admin" ? "admins remove members only" : "removing a member needs the admin or owner role");
  if (await isLastOwner(db, org, user)) throw new ConflictError("an org keeps at least one owner: promote another person first");

  await db.query("UPDATE memberships SET status = 'removed', left_at = now() WHERE org_id = $1 AND user_id = $2 AND status = 'active'", [org, user]);
  await db.query("UPDATE api_keys SET revoked_at = now() WHERE org_id = $1 AND user_id = $2 AND revoked_at IS NULL", [org, user]);
  await db.query("UPDATE invites SET revoked_at = now() WHERE org_id = $1 AND created_by = $2 AND redeemed_at IS NULL AND revoked_at IS NULL", [org, user]);
  const running = await many(db, z.object({ id: z.uuid() }),
    "SELECT id FROM sessions WHERE org_id = $1 AND user_id = $2 AND status IN ('running', 'idle')", [org, user]);
  for (const s of running) await stopSession(db, org, s.id);
  await audit(db, org, actor?.user ?? null, leaving ? "member.leave" : "member.remove", user, { role: target });
}

// --- Invites (P9.1 D6): a one-time code, stored only as its hash ---

export const InviteDays = z.number().int().min(1).max(30);

/** D2, D6: an owner grants admin or member; an admin grants member. The operator (`actor` null) may grant owner. */
const canGrant = (actor: Actor, role: Role) =>
  actor === null || (actor.role === "owner" ? role !== "owner" : actor.role === "admin" && role === "member");

/**
 * D2, D6: a one-time code for one role. The operator may invite an owner, which is how an org with no person gets its first
 * one. Returns the code once.
 */
export async function createInvite(db: Db, org: string, actor: Actor, role: Role, note: string | null, days: number):
  Promise<{ id: string; code: string; role: Role; expires_at: string }> {
  if (!canGrant(actor, role)) throw new ForbiddenError(`you cannot invite an ${role}`);
  const code = newSecret();
  const row = await one(db, z.object({ id: z.uuid(), expires_at: timestamp }),
    `INSERT INTO invites (org_id, role, code_hash, note, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6::int)) RETURNING id, expires_at`,
    [org, role, hashSecret(code), note, actor?.user ?? null, InviteDays.parse(days)]);
  await audit(db, org, actor?.user ?? null, "invite.create", row.id, { role });
  return { id: row.id, code, role, expires_at: row.expires_at };
}

/**
 * D6: adds a person by email. Someone who already has an account joins now. For anyone else the add waits: whoever signs up
 * with that email joins this org and gets no personal org. The email is not verified (B-66), so add the address the person
 * will really sign up with.
 */
export async function addMember(db: Db, org: string, actor: Actor, email: string, role: Role, days: number): Promise<{ email: string; status: "added" | "pending" }> {
  if (!canGrant(actor, role)) throw new ForbiddenError(`you cannot add an ${role}`);
  const address = Email.parse(email);
  try {
    const [user] = await many(db, z.object({ id: z.uuid() }), "SELECT id FROM users WHERE email = $1", [address]);
    if (user) {
      await db.query("INSERT INTO memberships (org_id, user_id, role, invited_by) VALUES ($1, $2, $3, $4)", [org, user.id, role, actor?.user ?? null]);
    } else {
      await db.query(
        `INSERT INTO invites (org_id, role, email, created_by, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5::int))`,
        [org, role, address, actor?.user ?? null, InviteDays.parse(days)]);
    }
    await audit(db, org, actor?.user ?? null, "member.add", address, { role, status: user ? "added" : "pending" });
    return { email: address, status: user ? "added" : "pending" };
  } catch (err) {
    if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new ConflictError(`${address} is already a member, or already added and waiting`);
    throw err;
  }
}

export const listInvites = (db: Db, org: string) => many(db, InviteView,
  `SELECT id, role, email, note, expires_at, created_at,
     CASE WHEN redeemed_at IS NOT NULL THEN 'redeemed' WHEN revoked_at IS NOT NULL THEN 'revoked'
          WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS status
   FROM invites WHERE org_id = $1 ORDER BY created_at DESC`, [org]);

/** D2: an owner revokes any invite; an admin revokes member invites only. */
export async function revokeInvite(db: Db, org: string, id: string, actor: Actor): Promise<void> {
  await one(db, z.object({ id: z.uuid() }),
    `UPDATE invites SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND redeemed_at IS NULL AND revoked_at IS NULL
       AND ($3::boolean OR role = 'member') RETURNING id`,
    [id, org, actor?.role === "owner"]);
  await audit(db, org, actor?.user ?? null, "invite.revoke", id);
}

/** D6: a signed-in person redeems a code and becomes an active member. A code works once, until it expires or is revoked. */
export async function redeemInvite(db: Db, user: string, code: string): Promise<{ org: string; role: Role }> {
  try {
    const row = await one(db, z.object({ org: z.uuid(), role: Role }),
      `WITH claim AS (UPDATE invites SET redeemed_at = now(), redeemed_by = $1::uuid
         WHERE code_hash = $2 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
         RETURNING org_id, role, created_by)
       INSERT INTO memberships (org_id, user_id, role, invited_by) SELECT org_id, $1::uuid, role, created_by FROM claim
       RETURNING org_id AS org, role`, [user, hashSecret(code)]);
    await audit(db, row.org, user, "invite.redeem", user, { role: row.role });
    return row;
  } catch (err) {
    if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new ConflictError("you are already a member of that org");
    throw err;
  }
}

// --- Model keys (P9.1 D3): the org's own key per provider, sealed with the vault. The caller seals it. ---

export async function putModelKey(db: Db, org: string, provider: ModelProvider, sealed: Buffer, actor: string): Promise<z.output<typeof ModelKeyView>> {
  const row = await one(db, ModelKeyView,
    `INSERT INTO model_keys (org_id, provider, sealed) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, provider) DO UPDATE SET sealed = excluded.sealed, updated_at = now()
     RETURNING provider, created_at, updated_at`, [org, provider, sealed]);
  await audit(db, org, actor, "model_key.set", provider);
  return row;
}

export const listModelKeys = (db: Db, org: string) => many(db, ModelKeyView,
  "SELECT provider, created_at, updated_at FROM model_keys WHERE org_id = $1 ORDER BY provider", [org]);

export async function removeModelKey(db: Db, org: string, provider: ModelProvider, actor: string): Promise<void> {
  await one(db, z.object({ provider: ModelProvider }), "DELETE FROM model_keys WHERE org_id = $1 AND provider = $2 RETURNING provider", [org, provider]);
  await audit(db, org, actor, "model_key.remove", provider);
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

// --- Bots (P17.1). A bot belongs to its maker (D3): a read or write by name is scoped to the maker as well as the org. ---

const BOT_SELECT = `SELECT b.id, b.name, b.harness, b.model, s.id AS session_id, b.created_at
  FROM bots b LEFT JOIN sessions s ON s.bot_id = b.id WHERE b.org_id = $1`;

export const listBots = (db: Db, org: string, user: string): Promise<BotView[]> =>
  many(db, BotView, `${BOT_SELECT} AND b.user_id = $2 ORDER BY b.name`, [org, user]);

/** A bot the maker owns, by name. Anything else is not found, so no one else learns it exists (D3). */
export async function getBot(db: Db, org: string, user: string, name: string): Promise<BotRow> {
  const [bot] = await many(db, BotRow, `${BOT_SELECT} AND b.user_id = $2 AND b.name = $3`, [org, user, name]);
  if (!bot) throw new NotFoundError(`no bot named ${name}: agentbase bot list`);
  return bot;
}

/** A bot by its id, within the org. The session's own bot, which its owner's session already gives access to. */
export const getBotById = (db: Db, org: string, id: string): Promise<BotRow> => one(db, BotRow, `${BOT_SELECT} AND b.id = $2`, [org, id]);

/** P17.1 D1: makes a bot. A name is unique in the org; the harness and model are checked by the caller. */
export async function createBot(db: Db, org: string, user: string, b: { name: string; harness: string; model: string }): Promise<void> {
  try {
    await db.query("INSERT INTO bots (org_id, user_id, name, harness, model) VALUES ($1, $2, $3, $4, $5)", [org, user, b.name, b.harness, b.model]);
  } catch (err) {
    if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new ConflictError(`a bot named ${b.name} exists: bot edit ${b.name} changes it`);
    throw err;
  }
  await audit(db, org, user, "bot.create", b.name, { harness: b.harness, model: b.model });
}

/**
 * P17.1 D1, D5: sets a bot's harness and model, and its session's with them, in one statement. A harness change clears the session's
 * harness session id, so the other harness starts without this one's conversation. The change is audited with both values (D1).
 */
export async function setBot(db: Db, org: string, actor: string, before: BotRow, next: { harness: string; model: string }): Promise<void> {
  await db.query(
    `WITH b AS (UPDATE bots SET harness = $3, model = $4 WHERE id = $2 AND org_id = $1 RETURNING id)
     UPDATE sessions SET model = $4, harness_session_id = CASE WHEN $5::boolean THEN NULL ELSE harness_session_id END
     WHERE bot_id IN (SELECT id FROM b)`,
    [org, before.id, next.harness, next.model, before.harness !== next.harness]);
  await audit(db, org, actor, "bot.edit", before.name, { from: { harness: before.harness, model: before.model }, to: next });
}

// --- Sessions, messages and events ---

export const getSession = (db: Db, org: string, id: string): Promise<Session> =>
  one(db, Session, "SELECT * FROM sessions WHERE id = $2 AND org_id = $1", [org, id]);

/**
 * P13.1 D5: the org's sessions the caller may see, newest activity first. Everyone sees their own and the org's sessions with no
 * person; an owner or admin (`all`) sees every one. The title is the first message, and only the person who started the session
 * gets it (P9.1 D5), so a teammate's prompts never reach this list.
 */
export function listSessions(db: Db, o: { org: string; user: string | null; all: boolean; mine: boolean; limit: number }): Promise<SessionListing[]> {
  return many(db, SessionListing,
    `SELECT s.id, b.name AS bot, s.status, s.created_at,
       GREATEST(s.created_at, (SELECT max(e.created_at) FROM events e WHERE e.session_id = s.id)) AS last_activity,
       COALESCE(s.user_id = $3::uuid, false) AS mine,
       CASE WHEN s.user_id = $3::uuid THEN
         (SELECT split_part(m.text, chr(10), 1) FROM messages m WHERE m.session_id = s.id AND m.author = 'user' ORDER BY m.created_at LIMIT 1)
       END AS title
     FROM sessions s LEFT JOIN bots b ON b.id = s.bot_id
     WHERE s.org_id = $1
       AND ($2::boolean OR s.user_id IS NULL OR s.user_id = $3::uuid)
       AND (NOT $4::boolean OR s.user_id = $3::uuid)
     ORDER BY last_activity DESC
     LIMIT $5::int`,
    [o.org, o.all, o.user, o.mine, o.limit]);
}

/** P1.3 D5, L2: a session that is not running or idle stays as it is. Stopping twice is not an error. */
export async function stopSession(db: Db, org: string, id: string): Promise<Session> {
  const [stopped] = await many(db, Session,
    "UPDATE sessions SET status = 'stopped' WHERE id = $2 AND org_id = $1 AND status IN ('running', 'idle') RETURNING *", [org, id]);
  if (!stopped) return getSession(db, org, id);
  await appendEvent(db, org, id, { kind: "session_status", payload: { status: stopped.status } });
  await dropQueued(db, org, id, "stopped");
  return stopped;
}

/** The user's message becomes an event (P1.3 D3). A pending one also makes the session running; a queued one waits its turn (P17.3 D4). */
async function announceMessage(db: Db, org: string, sessionId: string, message: Pick<Message, "id" | "text" | "state">): Promise<void> {
  await appendEvent(db, org, sessionId, { kind: "message", message_id: message.id, payload: { author: "user", text: message.text } });
  if (message.state === "pending") await appendEvent(db, org, sessionId, { kind: "session_status", payload: { status: "running" } });
}

/** A session's start, resolved by the caller: its bot, its model and where it runs (P14.1 D1, D3, D11, P17.1 D4). */
export interface NewSession {
  text: string; key?: string; user: string | null;
  bot: string | null; model: string; placement: Placement;
}

/** Where a session runs, as resolved when it was made: a named sandbox's machine, or a provider and its connection (P14.1 D3). */
export interface Placement { machine_id: string | null; provider: Provider | null; connection: string | null }

/**
 * Starts a running session with its first message. The session and the message are one statement, so a session never exists without
 * its message. A repeated idempotency key returns the first session.
 */
export async function createSession(db: Db, org: string, s: NewSession): Promise<Session> {
  const [created] = await many(db, Session.extend({ message_id: z.uuid() }),
    `WITH s AS (
       INSERT INTO sessions (org_id, bot_id, model, machine_id, provider, connection, status, idempotency_key, user_id)
       VALUES ($1, $2::uuid, $3, $4::uuid, $5, $6, 'running', $7, $8::uuid) ON CONFLICT (org_id, idempotency_key) DO NOTHING RETURNING *),
     m AS (INSERT INTO messages (session_id, author, text, user_id) SELECT id, 'user', $9, $8::uuid FROM s RETURNING id)
     SELECT s.*, m.id AS message_id FROM s, m`,
    [org, s.bot, s.model, s.placement.machine_id, s.placement.provider, s.placement.connection, s.key ?? null, s.user, MessageText.parse(s.text)]);
  if (created) {
    await announceMessage(db, org, created.id, { id: created.message_id, text: s.text, state: "pending" });
    return created;
  }
  return one(db, Session, "SELECT * FROM sessions WHERE org_id = $1 AND idempotency_key = $2", [org, s.key ?? null]);
}

/**
 * P18.2 D1, D2: an interactive session and its message, in one statement. The message is running and its lease is held by the person, so
 * its placeholders are valid while the lease is. The session is on a named sandbox's machine, with its conversation id stored (D6).
 */
export const createInteractiveSession = (db: Db, org: string, s: { user: string; model: string; machine: string; harnessSession: string; leaseMs: number }) =>
  one(db, z.object({ session_id: z.uuid(), message_id: z.uuid() }),
    `WITH s AS (
       INSERT INTO sessions (org_id, model, machine_id, status, user_id, harness_session_id)
       VALUES ($1, $2, $3::uuid, 'running', $4::uuid, $5) RETURNING id),
     m AS (
       INSERT INTO messages (session_id, author, text, user_id, state, kind, lease_owner, lease_expires_at)
       SELECT id, 'user', 'interactive terminal', $4::uuid, 'running', 'interactive', $4::uuid::text, now() + $6::int * interval '1 millisecond' FROM s
       RETURNING id, session_id)
     SELECT session_id, id AS message_id FROM m`,
    [org, s.model, s.machine, s.user, s.harnessSession, s.leaseMs]);

/** P14.1 D11: the enabled models, the default first. */
export const listModels = (db: Db) => many(db, ModelView,
  `SELECT id, harness, label, is_default AS "default" FROM models WHERE enabled ORDER BY is_default DESC, id`, []);

/** P14.1 D11: sets a session's model. The stored harness session id is cleared when the harness changes, so the new one starts fresh. */
export async function setSessionModel(db: Db, org: string, id: string, model: string, clearHarnessSession: boolean): Promise<Session> {
  return one(db, Session,
    `UPDATE sessions SET model = $3, harness_session_id = CASE WHEN $4::boolean THEN NULL ELSE harness_session_id END
     WHERE id = $2 AND org_id = $1 RETURNING *`, [org, id, model, clearHarnessSession]);
}

/** P14.1 D3: the org's default sandbox provider, or null. */
export const defaultProvider = async (db: Db, org: string): Promise<Provider | null> =>
  (await one(db, z.object({ provider: z.enum(PROVIDERS).nullable() }), "SELECT default_provider AS provider FROM orgs WHERE id = $1", [org])).provider;

/** P14.1 D3: sets or clears (null) the org's default provider. A provider with no connection cannot be the default. */
export async function setDefaultProvider(db: Db, org: string, actor: string, provider: Provider | null): Promise<void> {
  if (provider !== null) {
    const [{ n }] = await many(db, z.object({ n: z.number().int() }),
      "SELECT count(*)::int AS n FROM sandbox_connections WHERE org_id = $1 AND provider = $2", [org, provider]);
    if (!n) throw new ConflictError(`no ${provider} connection: run agentbase provider add ${provider}`);
  }
  const from = await defaultProvider(db, org);
  await db.query("UPDATE orgs SET default_provider = $2 WHERE id = $1", [org, provider]);
  await audit(db, org, actor, "org.default_provider", provider, { from });
}

/**
 * P1.3 D4, P17.3 D4: an idle session takes the message as its next turn. A running one queues it, up to `queueCap` waiting messages,
 * and the turn that ends next runs it (queue.ts endTurn). A repeated idempotency key returns the first message. `user` is the sender (L2).
 */
export async function sendMessage(db: Db, org: string, sessionId: string, text: string, key: string | undefined, user: string | null, queueCap: number): Promise<Message> {
  const body = MessageText.parse(text);
  const [first] = key ? await many(db, Message,
    "SELECT m.* FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.org_id = $1 AND s.id = $2 AND m.idempotency_key = $3",
    [org, sessionId, key]) : [];
  if (first) return first;

  const [started] = await many(db, Message,
    `WITH s AS (UPDATE sessions SET status = 'running' WHERE id = $2 AND org_id = $1 AND status = 'idle' RETURNING id)
     INSERT INTO messages (session_id, author, text, idempotency_key, user_id) SELECT id, 'user', $3, $4, $5::uuid FROM s RETURNING *`,
    [org, sessionId, body, key ?? null, user]);
  const [queued] = started ? [] : await many(db, Message,
    `INSERT INTO messages (session_id, author, text, idempotency_key, user_id, state)
     SELECT s.id, 'user', $3, $4, $5::uuid, 'queued' FROM sessions s
     WHERE s.id = $2 AND s.org_id = $1 AND s.status IN ('running', 'idle')
       AND (SELECT count(*) FROM messages q WHERE q.session_id = s.id AND q.state = 'queued') < $6::int
     RETURNING *`,
    [org, sessionId, body, key ?? null, user, queueCap]);
  const message = started ?? queued;
  if (!message) {
    const session = await getSession(db, org, sessionId);
    if (session.status === "running" || session.status === "idle") throw new ConflictError(`the queue is full: ${queueCap} messages wait for this session`);
    throw new ConflictError(`session is ${session.status}`);
  }
  await announceMessage(db, org, sessionId, message);
  return message;
}

/** P17.3 D4: a message queued behind a session that stopped or failed never runs. It is dropped, and each drop is an event. */
export async function dropQueued(db: Db, org: string, sessionId: string, status: "stopped" | "failed"): Promise<void> {
  const dropped = await many(db, z.object({ id: z.uuid() }),
    "UPDATE messages SET state = 'dropped' WHERE session_id = $1 AND state = 'queued' RETURNING id", [sessionId]);
  for (const m of dropped) {
    await appendEvent(db, org, sessionId, { kind: "session_status", message_id: m.id, payload: { status, reason: "queued message dropped" } });
  }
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
