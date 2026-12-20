// One Durable Object per user, named by the WorkOS user id. Runs the control plane's real schema and the tokens table on its own
// SQLite storage. The Durable Object is the tenancy boundary: a record in another user's object is simply not found here.
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import schema from "./schema.generated";
import { SqlDb } from "./db";
import type { Account } from "./workos";
import {
  REFRESH_SECONDS,
  SESSION_SECONDS,
  SCOPES,
  TOKENS_SCHEMA,
  expiresAfter,
  isExpired,
  mintToken,
  sha256Hex,
  storedToken,
  tokenView,
  type Kind,
  type Principal,
  type Scope,
  type StoredToken,
  type TokenPair,
  type TokenView,
} from "./tokens";
import type { Env } from "./env";
import { providerView, subscriptionView, type ProviderName, type ProviderView, type SubscriptionView, type LoginProvider } from "./providers";
import { machineRow, sessionView, type MachineRow, type MachineState, type NewMachine, type SessionView } from "./machines";
import type { SealedColumn } from "./vault";
import type { ImportItem, ImportKind, ImportReport, SealedImport } from "./import";
import { PendingSignInRow, connectionRow, type ConnectionRow, type NewConnection, type NewSignIn, type PendingSignIn } from "./connections";

const SELECT_TOKEN = `SELECT id, user_id, kind, name, scopes, created_at, last_used_at, expires_at, revoked_at, parent_id FROM tokens`;
const SELECT_MACHINE = `SELECT id, name, provider, connection, image, timeout_minutes, state, provider_sandbox_id, created_at FROM machines`;

/** The account's email, for the deletion check. deleting_at is set once deletion has begun, and every later request is refused. */
const ACCOUNT_SCHEMA = `
CREATE TABLE IF NOT EXISTS account (
  user_id     TEXT PRIMARY KEY REFERENCES users,
  email       TEXT NOT NULL,
  deleting_at TEXT
);
`;

/**
 * Device sign-ins in progress (P2.5). A row lives until its sign-in is approved, denied, expired or stopped, so a sign-in survives the
 * object going to sleep. The device code is sealed under device_key_id, like every credential.
 */
const SIGN_INS_SCHEMA = `
CREATE TABLE IF NOT EXISTS sign_ins (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users,
  connector        TEXT NOT NULL,
  base_url         TEXT NOT NULL,
  client_id        TEXT NOT NULL,
  device_code      BLOB NOT NULL,
  device_key_id    TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL,
  next_at          TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

/** A machine whose sandbox must be destroyed before the account is deleted. */
export const sandboxRow = z.object({
  machine_id: z.string(),
  provider: z.string(),
  connection: z.string().nullable(),
  provider_sandbox_id: z.string(),
});
export type SandboxRow = z.infer<typeof sandboxRow>;

/** One row ready to insert. The hash is the only thing that stands for the token. */
interface NewRow {
  id: string;
  user_id: string;
  kind: Kind;
  name: string;
  hash: string;
  scopes: string;
  created_at: string;
  expires_at: string | null;
  parent_id: string | null;
}

interface Minted {
  token: string;
  row: NewRow;
}

export class User extends DurableObject<Env> {
  private readonly db: SqlDb;
  /** Set by claimProviderRead. Memory only. */
  private providerRead = false;

  constructor(private readonly state: DurableObjectState, env: Env) {
    super(state, env);
    this.db = new SqlDb(state.storage.sql, (fn) => state.storage.transactionSync(fn));
    state.blockConcurrencyWhile(async () => this.createSchema());
  }

  private createSchema(): void {
    this.db.exec(schema);
    this.db.exec(TOKENS_SCHEMA);
    this.db.exec(ACCOUNT_SCHEMA);
    this.db.exec(SIGN_INS_SCHEMA);
  }

  /** Creates the user's row on first sign-in, and keeps the email WorkOS confirmed. Repeat sign-ins change nothing else. */
  signIn(account: Account): void {
    this.db.transaction(() => {
      this.db.run("INSERT OR IGNORE INTO users (id) VALUES (?)", [account.id]);
      this.db.run(
        "INSERT INTO account (user_id, email) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET email = excluded.email",
        [account.id, account.email],
      );
    });
  }

  /** A CLI or desktop sign-in: the user row and a new family of tokens, written together. Called only after WorkOS confirms. */
  async signInWithTokens(account: Account): Promise<TokenPair> {
    const { pair, rows } = await this.issuePair(account.id, null, new Date());
    this.db.transaction(() => {
      this.signIn(account);
      for (const row of rows) this.insert(row);
    });
    return pair;
  }

  /** Ends the family of the session the caller presented. Other sign-ins and API tokens keep working. */
  logout(sessionId: string): void {
    this.revokeFamily(sessionId, new Date().toISOString());
  }

  /** True once deletion has begun. Nothing in a deleting account authenticates. */
  private deleting(): boolean {
    return this.db.query("SELECT 1 FROM account WHERE deleting_at IS NOT NULL").length > 0;
  }

  /**
   * Step 1 of deletion: refuses every later request. Returns false when the confirmation is not this account's email,
   * and then nothing changes.
   */
  beginDeletion(confirm: string): boolean {
    const [row] = this.db.query("SELECT email FROM account");
    if (!row || String(row.email) !== confirm.toLowerCase()) return false;
    this.db.run("UPDATE account SET deleting_at = ?", [new Date().toISOString()]);
    return true;
  }

  /** The machines whose sandboxes exist and must be destroyed. A device machine has none to destroy. */
  sandboxesOf(userId: string): SandboxRow[] {
    return this.db
      .query(
        "SELECT id AS machine_id, provider, connection, provider_sandbox_id FROM machines WHERE user_id = ? AND provider_sandbox_id IS NOT NULL AND state IS NOT 'destroyed'",
        [userId],
      )
      .map((row) => sandboxRow.parse(row));
  }

  /** Step 3 of deletion: every row and sealed value in this object, then the empty schema again, so a later sign-in starts clean. */
  async wipe(): Promise<void> {
    await this.state.storage.deleteAll();
    this.createSchema();
  }

  /**
   * Spends a refresh token and returns a new pair. Presenting a token that was already spent revokes its whole family,
   * so the newest session dies with it: the token was copied. Every failure returns null, so the caller answers one 401.
   */
  async rotate(token: string): Promise<TokenPair | null> {
    const spent = await this.byToken(token);
    if (!spent || spent.kind !== "refresh" || this.deleting()) return null;
    const now = new Date();
    const at = now.toISOString();
    if (spent.revoked_at !== null) {
      this.revokeFamily(spent.id, at);
      return null;
    }
    if (isExpired(spent.expires_at, now)) return null;

    const { pair, rows } = await this.issuePair(spent.user_id, spent.id, now);
    // The spend is conditional, so two rotations racing on one token cannot both succeed.
    return this.db.transaction(() => {
      const { changes } = this.db.run(
        "UPDATE tokens SET revoked_at = ?, last_used_at = ? WHERE id = ? AND revoked_at IS NULL",
        [at, at, spent.id],
      );
      if (changes === 0) {
        this.revokeFamily(spent.id, at);
        return null;
      }
      for (const row of rows) this.insert(row);
      return pair;
    });
  }

  /** The principal for a presented token, or null for an unknown, wrong, expired or revoked one. Updates last_used_at. */
  async verify(token: string): Promise<Principal | null> {
    const row = await this.byToken(token);
    const now = new Date();
    if (!row || row.revoked_at !== null || isExpired(row.expires_at, now) || this.deleting()) return null;
    this.db.run("UPDATE tokens SET last_used_at = ? WHERE id = ?", [now.toISOString(), row.id]);
    return { id: row.id, user_id: row.user_id, kind: row.kind, scopes: row.scopes };
  }

  listTokens(userId: string): TokenView[] {
    return this.db
      .query(`${SELECT_TOKEN} WHERE user_id = ? ORDER BY created_at`, [userId])
      .map((row) => tokenView.parse(row));
  }

  /** Creates an API token. The plaintext is returned here and nowhere else. The caller has checked the scopes it grants. */
  async createApiToken(
    userId: string,
    input: { name: string; scopes: Scope[]; expiresInDays?: number },
  ): Promise<{ token: string; view: TokenView }> {
    const now = new Date();
    const expiresAt = input.expiresInDays === undefined ? null : expiresAfter(input.expiresInDays * 24 * 60 * 60, now);
    const minted = await this.mint({ kind: "api", userId, name: input.name, scopes: input.scopes, expiresAt, now });
    this.insert(minted.row);
    const view = tokenView.parse({
      id: minted.row.id,
      kind: "api",
      name: minted.row.name,
      scopes: input.scopes,
      created_at: minted.row.created_at,
      last_used_at: null,
      expires_at: expiresAt,
      revoked_at: null,
      parent_id: null,
    });
    return { token: minted.token, view };
  }

  /** Revokes one token. Returns false when the user has no such token, so the caller can answer 404. */
  revokeToken(userId: string, id: string): boolean {
    const at = new Date().toISOString();
    const { changes } = this.db.run(
      "UPDATE tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      [at, id, userId],
    );
    if (changes > 0) return true;
    return this.db.query("SELECT 1 FROM tokens WHERE id = ? AND user_id = ?", [id, userId]).length > 0;
  }

  /** The user's machines that are not destroyed, oldest first. */
  listMachines(userId: string): MachineRow[] {
    return this.db
      .query(`${SELECT_MACHINE} WHERE user_id = ? AND state IS NOT 'destroyed' ORDER BY created_at`, [userId])
      .map((row) => machineRow.parse(row));
  }

  machine(userId: string, id: string): MachineRow | null {
    const [row] = this.db.query(`${SELECT_MACHINE} WHERE user_id = ? AND id = ? AND state IS NOT 'destroyed'`, [userId, id]);
    return row ? machineRow.parse(row) : null;
  }

  /** Inserts a machine with no sandbox yet. Null when the user already has a live machine with that name. */
  insertMachine(userId: string, machine: NewMachine): MachineRow | null {
    return this.db.transaction(() => {
      const taken = this.db.query("SELECT 1 FROM machines WHERE user_id = ? AND name = ? AND state IS NOT 'destroyed'", [userId, machine.name]);
      if (taken.length > 0) return null;
      this.db.run(
        "INSERT INTO machines (id, user_id, name, provider, connection, image, timeout_minutes) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [machine.id, userId, machine.name, machine.provider, machine.connection, machine.image, machine.timeout_minutes],
      );
      return this.machine(userId, machine.id);
    });
  }

  /** Sets a machine's state. A sandbox id is kept once it is set, so a destroyed machine still names the sandbox it had. */
  updateMachine(userId: string, id: string, state: MachineState, sandboxId?: string): void {
    this.db.run("UPDATE machines SET state = ?, provider_sandbox_id = COALESCE(?, provider_sandbox_id) WHERE user_id = ? AND id = ?", [
      state,
      sandboxId ?? null,
      userId,
      id,
    ]);
  }

  /** The sealed key a provider connection holds. The Worker opens it; nothing else reads it. */
  providerSecret(userId: string, provider: string, name: string): { sealed: Uint8Array; key_id: string | null } | null {
    const [row] = this.db.query("SELECT sealed, key_id FROM sandbox_connections WHERE user_id = ? AND provider = ? AND name = ?", [
      userId,
      provider,
      name,
    ]);
    return row ? { sealed: new Uint8Array(row.sealed as ArrayBuffer), key_id: row.key_id as string | null } : null;
  }

  /** The sessions on one machine, newest first. Phase 4 writes them; until then the list is empty. */
  sessions(userId: string, machineId: string): SessionView[] {
    return this.db
      .query(
        "SELECT id, agent, repo, model, policy, ended_at, created_at FROM agent_sessions WHERE user_id = ? AND machine_id = ? ORDER BY created_at DESC",
        [userId, machineId],
      )
      .map((row) => sessionView.parse(row));
  }

  /**
   * True for the first caller since this object started, and false after that. The flag lives in memory: a cold object
   * reads each sandbox's state from its provider again, since the provider may have paused or stopped one on its own.
   */
  claimProviderRead(): boolean {
    if (this.providerRead) return false;
    this.providerRead = true;
    return true;
  }

  /** Gives the claim back when the read failed, so the next request tries again. */
  releaseProviderRead(): void {
    this.providerRead = false;
  }

  /** Provider keys by provider and name. The sealed value is never selected, so it never reaches a view. */
  listProviders(userId: string): ProviderView[] {
    return this.db
      .query("SELECT provider, name, updated_at FROM sandbox_connections WHERE user_id = ? ORDER BY provider, name", [userId])
      .map((row) => providerView.parse(row));
  }

  /** Sets a key, replacing any key already under the same provider and name. Called only after the key has been checked. */
  putProvider(userId: string, provider: ProviderName, name: string, sealed: SealedColumn): ProviderView {
    const at = new Date().toISOString();
    this.db.run(
      `INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, provider, name) DO UPDATE SET sealed = excluded.sealed, key_id = excluded.key_id, updated_at = excluded.updated_at`,
      [userId, provider, name, sealed.sealed, sealed.key_id, at],
    );
    return providerView.parse({ provider, name, updated_at: at });
  }

  /** Connections, without any sealed column: the views are built from these rows. */
  listConnections(userId: string): ConnectionRow[] {
    return this.db
      .query("SELECT id, connector, account, details, access, broken, expires_at, created_at FROM connections WHERE user_id = ? ORDER BY connector, account", [userId])
      .map((row) => connectionRow.parse(row));
  }

  /**
   * Stores a connection, replacing the one already under the same connector and account (a reconnect). Returns its id: the same id
   * when it replaced one. Called only after the key or the sign-in has been checked.
   */
  saveConnection(userId: string, input: NewConnection): string {
    const [row] = this.db.query(
      `INSERT INTO connections (id, user_id, connector, account, sealed, sealed_key_id, details, expires_at, renewal, renewal_key_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, connector, account) DO UPDATE SET
         sealed = excluded.sealed, sealed_key_id = excluded.sealed_key_id, details = excluded.details,
         expires_at = excluded.expires_at, renewal = excluded.renewal, renewal_key_id = excluded.renewal_key_id, broken = NULL
       RETURNING id`,
      [
        crypto.randomUUID(),
        userId,
        input.connector,
        input.account,
        input.sealed.sealed,
        input.sealed.key_id,
        JSON.stringify(input.details),
        input.expires_at,
        input.renewal?.sealed ?? null,
        input.renewal?.key_id ?? null,
      ],
    );
    return String(row.id);
  }

  /** Removes one connection. Returns false when the user has no such connection, so the caller can answer 404. */
  removeConnection(userId: string, id: string): boolean {
    return this.db.run("DELETE FROM connections WHERE user_id = ? AND id = ?", [userId, id]).changes > 0;
  }

  addPendingSignIn(userId: string, input: NewSignIn): void {
    this.db.run(
      `INSERT INTO sign_ins (id, user_id, connector, base_url, client_id, device_code, device_key_id, interval_seconds, next_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        userId,
        input.connector,
        input.base_url,
        input.client_id,
        input.device_code.sealed,
        input.device_code.key_id,
        input.interval_seconds,
        input.next_at,
        input.expires_at,
      ],
    );
  }

  /** The device sign-in with this id, or null: another user's, a finished one, or none. */
  pendingSignIn(userId: string, id: string): PendingSignIn | null {
    const [row] = this.db.query(
      "SELECT id, connector, base_url, client_id, device_code, device_key_id, interval_seconds, next_at, expires_at FROM sign_ins WHERE user_id = ? AND id = ?",
      [userId, id],
    );
    if (!row) return null;
    return PendingSignInRow.parse({ ...row, device_code: new Uint8Array(row.device_code as ArrayBuffer) });
  }

  /** Records when GitHub may next be asked about a sign-in, and the interval it asked for. */
  setPendingWait(userId: string, id: string, nextAt: string, intervalSeconds: number): void {
    this.db.run("UPDATE sign_ins SET next_at = ?, interval_seconds = ? WHERE user_id = ? AND id = ?", [nextAt, intervalSeconds, userId, id]);
  }

  removePendingSignIn(userId: string, id: string): void {
    this.db.run("DELETE FROM sign_ins WHERE user_id = ? AND id = ?", [userId, id]);
  }

  /** Removes one key. Returns false when the user has no such key, so the caller can answer 404. */
  removeProvider(userId: string, provider: ProviderName, name: string): boolean {
    return this.db.run("DELETE FROM sandbox_connections WHERE user_id = ? AND provider = ? AND name = ?", [userId, provider, name]).changes > 0;
  }

  listSubscriptions(userId: string): SubscriptionView[] {
    return this.db
      .query("SELECT provider, expires_at, created_at FROM subscriptions WHERE user_id = ? ORDER BY provider", [userId])
      .map((row) => subscriptionView.parse(row));
  }

  /** Stores one agent login per provider, replacing the one already there. */
  putSubscription(userId: string, provider: LoginProvider, sealed: SealedColumn, expiresAt: string): SubscriptionView {
    const at = new Date().toISOString();
    this.db.run(
      `INSERT INTO subscriptions (user_id, provider, sealed, key_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, provider) DO UPDATE SET sealed = excluded.sealed, key_id = excluded.key_id, expires_at = excluded.expires_at, created_at = excluded.created_at`,
      [userId, provider, sealed.sealed, sealed.key_id, expiresAt, at],
    );
    return subscriptionView.parse({ provider, expires_at: expiresAt, created_at: at });
  }

  /**
   * Writes an import in one transaction (P3.3). A row whose name the account already holds is skipped and reported, so importing the
   * same account twice writes nothing the second time. The values are sealed by the caller; this writes them as they are.
   */
  importRows(userId: string, rows: SealedImport): ImportReport {
    return this.db.transaction(() => {
      const report: ImportReport = { imported: [], skipped: [] };
      const taken = (sql: string, params: string[]) => this.db.query(sql, [userId, ...params]).length > 0;
      const record = (kind: ImportKind, name: string, present: boolean, write: () => void) => {
        const item: ImportItem = { kind, name };
        if (present) return void report.skipped.push(item);
        write();
        report.imported.push(item);
      };

      for (const row of rows.machines) {
        record("machines", row.name, taken("SELECT 1 FROM machines WHERE user_id = ? AND name = ? AND state IS NOT 'destroyed'", [row.name]), () =>
          this.db.run(
            "INSERT INTO machines (id, user_id, name, provider, connection, image, timeout_minutes) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [crypto.randomUUID(), userId, row.name, row.provider, row.connection, row.image, row.timeout_minutes],
          ),
        );
      }
      for (const row of rows.sandbox_connections) {
        record("sandbox_connections", `${row.provider}/${row.name}`, taken("SELECT 1 FROM sandbox_connections WHERE user_id = ? AND provider = ? AND name = ?", [row.provider, row.name]), () =>
          this.db.run("INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, ?, ?, ?, ?)", [userId, row.provider, row.name, row.sealed.sealed, row.sealed.key_id]),
        );
      }
      for (const row of rows.subscriptions) {
        record("subscriptions", row.provider, taken("SELECT 1 FROM subscriptions WHERE user_id = ? AND provider = ?", [row.provider]), () =>
          this.db.run("INSERT INTO subscriptions (user_id, provider, sealed, key_id, expires_at) VALUES (?, ?, ?, ?, ?)", [userId, row.provider, row.sealed.sealed, row.sealed.key_id, row.expires_at]),
        );
      }
      for (const row of rows.connections) {
        record("connections", `${row.connector}/${row.account}`, taken("SELECT 1 FROM connections WHERE user_id = ? AND connector = ? AND account = ?", [row.connector, row.account]), () =>
          this.db.run(
            `INSERT INTO connections (id, user_id, connector, account, sealed, sealed_key_id, details, access, expires_at, renewal, renewal_key_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              crypto.randomUUID(), userId, row.connector, row.account, row.sealed.sealed, row.sealed.key_id, JSON.stringify(row.details),
              row.access, row.expires_at, row.renewal?.sealed ?? null, row.renewal?.key_id ?? null,
            ],
          ),
        );
      }
      return report;
    });
  }

  /** A session and a refresh token. The session is the refresh token's child, so one revocation reaches both. */
  private async issuePair(
    userId: string,
    parentId: string | null,
    now: Date,
  ): Promise<{ pair: TokenPair; rows: NewRow[] }> {
    const sessionEnds = expiresAfter(SESSION_SECONDS, now);
    const refresh = await this.mint({
      kind: "refresh",
      userId,
      parentId,
      scopes: [],
      expiresAt: expiresAfter(REFRESH_SECONDS, now),
      now,
    });
    const session = await this.mint({
      kind: "session",
      userId,
      parentId: refresh.row.id,
      scopes: [...SCOPES.options],
      expiresAt: sessionEnds,
      now,
    });
    return {
      pair: { session: session.token, refresh: refresh.token, session_expires_at: sessionEnds },
      rows: [refresh.row, session.row],
    };
  }

  private async mint(input: {
    kind: Kind;
    userId: string;
    parentId?: string | null;
    name?: string;
    scopes: Scope[];
    expiresAt: string | null;
    now: Date;
  }): Promise<Minted> {
    const token = mintToken(input.kind, input.userId);
    const row: NewRow = {
      id: crypto.randomUUID(),
      user_id: input.userId,
      kind: input.kind,
      name: input.name ?? "",
      hash: await sha256Hex(token),
      scopes: JSON.stringify(input.scopes),
      created_at: input.now.toISOString(),
      expires_at: input.expiresAt,
      parent_id: input.parentId ?? null,
    };
    return { token, row };
  }

  private insert(row: NewRow): void {
    this.db.run(
      "INSERT INTO tokens (id, user_id, kind, name, hash, scopes, created_at, expires_at, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [row.id, row.user_id, row.kind, row.name, row.hash, row.scopes, row.created_at, row.expires_at, row.parent_id],
    );
  }

  private async byToken(token: string): Promise<StoredToken | null> {
    const [row] = this.db.query(`${SELECT_TOKEN} WHERE hash = ?`, [await sha256Hex(token)]);
    return row ? storedToken.parse(row) : null;
  }

  /** Revokes every live token linked to `id` through parent_id, in either direction. API tokens have no parent, so they are never in a family. */
  private revokeFamily(id: string, at: string): void {
    this.db.run(
      `WITH RECURSIVE family(id) AS (
         SELECT ?
         UNION
         SELECT t.id FROM tokens t JOIN family f ON t.parent_id = f.id
         UNION
         SELECT t.parent_id FROM tokens t JOIN family f ON t.id = f.id WHERE t.parent_id IS NOT NULL
       )
       UPDATE tokens SET revoked_at = ? WHERE id IN (SELECT id FROM family) AND revoked_at IS NULL`,
      [id, at],
    );
  }
}
