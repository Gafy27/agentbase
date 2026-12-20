// One Durable Object per user, named by the WorkOS user id. Runs the control plane's real schema and the tokens table on its own
// SQLite storage. The Durable Object is the tenancy boundary: a record in another user's object is simply not found here.
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import schema from "./schema.generated";
import { SqlDb } from "./db";
import type { Account } from "./workos";
import { activeKeyId, keyringOf, loadSettings, vaultKeyring } from "./settings";
import { log } from "./log";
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
import { machineRow, sessionRow, sessionView, type MachineRow, type MachineState, type NewMachine, type SessionRow, type SessionView } from "./machines";
import type { SealedColumn } from "./vault";
import { PendingSignInRow, connectionRow, type ConnectionRow, type NewConnection, type NewSignIn, type PendingSignIn } from "./connections";
import { ONCE_PER_TURN, pumpJob, runDueJobs, turnRow, type TurnRow } from "./turns";
import type { GitConnectionRow } from "./git";
import type { NewEvent } from "../../src/agent/events.ts";

const SELECT_TOKEN = `SELECT id, user_id, kind, name, scopes, created_at, last_used_at, expires_at, revoked_at, parent_id FROM tokens`;
const SELECT_MACHINE = `SELECT id, name, provider, connection, image, timeout_minutes, state, provider_sandbox_id, created_at FROM machines`;
const SELECT_SESSION = `SELECT id, machine_id, agent, model, policy, ended_at, created_at FROM agent_sessions`;
const SELECT_TURN = `SELECT id, session, prompt, state, sandbox, pid, log_path, read_offset, created_at, ended_at FROM turns`;

/**
 * Pump jobs (P4.1): one per running turn, named pump:<turn>, due at the time its next tick runs. failures counts ticks in a row that
 * threw. The object's alarm is set for the earliest due job, and cleared when none is left.
 */
const JOBS_SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  name     TEXT PRIMARY KEY,
  due_at   TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0
);
`;

// The quota counts (P6.2). A machine counts until it is destroyed; a sandbox counts while it runs; a token counts while it is usable.
const LIVE_MACHINES = `SELECT COUNT(*) AS n FROM machines WHERE user_id = ? AND state IS NOT 'destroyed'`;
const RUNNING_MACHINES_EXCEPT = `SELECT COUNT(*) AS n FROM machines WHERE user_id = ? AND state = 'running' AND id IS NOT ?`;
const LIVE_API_TOKENS = `SELECT COUNT(*) AS n FROM tokens WHERE user_id = ? AND kind = 'api' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`;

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

/**
 * Every sealed column in this object: its table, the blob, and the column that names the key which sealed it. NULL in a key column
 * is a local install's key, which is not the active one, so it counts as due for rotation. A new sealed column must be listed here,
 * or rotation will never reach it.
 */
const SEALED_COLUMNS = [
  { table: "sandbox_connections", sealed: "sealed", keyId: "key_id" },
  { table: "subscriptions", sealed: "sealed", keyId: "key_id" },
  { table: "connections", sealed: "sealed", keyId: "sealed_key_id" },
  { table: "connections", sealed: "renewal", keyId: "renewal_key_id" },
  { table: "sign_ins", sealed: "device_code", keyId: "device_key_id" },
] as const;
type SealedColumnSpec = (typeof SEALED_COLUMNS)[number];

/** Rows re-sealed per job run. Each run is one alarm, so a large object never holds the request path for long. */
const ROTATION_BATCH_ROWS = 50;

/** The backup job (P6.3): one backup a day, and a retry an hour after a failed one. */
const BACKUP_EVERY_MS = 24 * 60 * 60 * 1000;
const BACKUP_RETRY_MS = 60 * 60 * 1000;
/** The KV key holding when the next backup is due, as epoch milliseconds. deleteAll clears KV, so a deleted account has none. */
const NEXT_BACKUP = "next_backup";

const sealedRow = z.object({ rid: z.number(), sealed: z.instanceof(ArrayBuffer), key_id: z.string().nullable() });

interface StaleRow {
  column: SealedColumnSpec;
  rid: number;
  sealed: Uint8Array;
  key_id: string | null;
}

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
    state.blockConcurrencyWhile(async () => {
      this.createSchema();
      // Waking the object is what starts any job that is due, so a user who has been away is rotated and backed up the next time
      // they come back.
      await this.arm();
    });
  }

  private createSchema(): void {
    this.db.exec(schema);
    this.db.exec(TOKENS_SCHEMA);
    this.db.exec(ACCOUNT_SCHEMA);
    this.db.exec(SIGN_INS_SCHEMA);
    this.db.exec(JOBS_SCHEMA);
  }

  /** The object's alarm: runs every pump job that is due (turns.ts). */
  async alarm(): Promise<void> {
    await runDueJobs(this, this.env, new Date());
  }

  /** Creates the user's row on first sign-in, and keeps the email WorkOS confirmed. Repeat sign-ins change nothing else. */
  async signIn(account: Account): Promise<void> {
    this.upsertAccount(account);
    await this.arm();
  }

  private upsertAccount(account: Account): void {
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
      this.upsertAccount(account);
      for (const row of rows) this.insert(row);
    });
    await this.arm();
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
   * The object's one alarm (SPEC §3). It runs a rotation batch when rotation is due and takes the day's backup when one is due, then
   * arms the next alarm. Rotation asks for another run while rows remain and the run made progress: a run that re-seals nothing has
   * seen only rows it cannot open, so the job ends.
   */
  async alarm(): Promise<void> {
    const settings = loadSettings(this.env);
    const { resealed, remaining } = this.rotateBatch(vaultKeyring(settings), ROTATION_BATCH_ROWS);
    if (Date.now() >= (this.nextBackup() ?? Number.POSITIVE_INFINITY)) await this.runBackupJob(settings.BACKUP_RETENTION_DAYS);
    await this.arm(resealed > 0 && remaining > 0);
  }

  /**
   * Arms the one alarm: now while rotation has rows to re-seal, else at the next backup, else none. Called wherever a job may have
   * changed. Also gives an account that predates the backup job its schedule.
   */
  private async arm(rotating = this.rotationDue()): Promise<void> {
    this.ensureBackupSchedule();
    const next = rotating ? Date.now() : this.nextBackup();
    if (next === null) await this.state.storage.deleteAlarm();
    else await this.state.storage.setAlarm(next);
  }

  /** Rotation is due when a row names a key other than the active one. */
  private rotationDue(): boolean {
    const active = activeKeyId(this.env);
    return active !== null && this.staleCount(active) > 0;
  }

  /** When the next backup is due, as epoch milliseconds, or null when there is no schedule (no account yet, or deleted). */
  private nextBackup(): number | null {
    return this.state.storage.kv.get<number>(NEXT_BACKUP) ?? null;
  }

  /** An account's first backup is due a day after it is first seen. An object that already has a schedule keeps it. */
  private ensureBackupSchedule(): void {
    if (this.nextBackup() !== null || this.db.query("SELECT 1 FROM users").length === 0) return;
    this.state.storage.kv.put(NEXT_BACKUP, Date.now() + BACKUP_EVERY_MS);
  }

  /** The daily job. A failed write is logged with its error name and retried in an hour; it never stops the schedule. */
  private async runBackupJob(retentionDays: number): Promise<void> {
    const now = new Date();
    try {
      await this.backupNow(retentionDays, now);
      this.state.storage.kv.put(NEXT_BACKUP, now.getTime() + BACKUP_EVERY_MS);
    } catch (error) {
      log("error", "backup failed", { error: error instanceof Error ? error.name : "unknown" });
      this.state.storage.kv.put(NEXT_BACKUP, now.getTime() + BACKUP_RETRY_MS);
    }
  }

  /**
   * Writes today's backup to R2 and returns its date, or null when there is no account to back up or it is being deleted. A failed
   * write throws, so the operator route reports it; the daily job catches it instead.
   */
  async backupNow(retentionDays: number, now = new Date()): Promise<string | null> {
    const snap = this.snapshot(now);
    if (snap === null) return null;
    return writeBackup(this.env.BACKUPS, snap, keyringOf(this.env), retentionDays, now);
  }

  /** The object's data as a snapshot. Read in one synchronous step, so it is one moment. Null when there is no account or it is being deleted. */
  private snapshot(now: Date): Snapshot | null {
    const [user] = this.db.query("SELECT id FROM users");
    if (!user || this.deleting()) return null;
    const tables: Snapshot["tables"] = {};
    for (const table of this.tableNames()) {
      tables[table] = this.db
        .query(`SELECT * FROM "${table}"`)
        .map((row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, cellOf(value)])));
    }
    return { format: 1, user_id: String(user.id), taken_at: now.toISOString(), tables };
  }

  /** The object's own tables in creation order, so parents come before children. SQLite's and the Durable Object's internal tables are left out. */
  private tableNames(): string[] {
    return this.db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND substr(name, 1, 4) <> '_cf_' ORDER BY rowid")
      .map((row) => String(row.name));
  }

  private columnsOf(table: string): string[] {
    return this.db.query(`PRAGMA table_info("${table}")`).map((row) => String(row.name));
  }

  /**
   * Replaces the object's data with a snapshot, then revokes every token, so an old backup cannot bring back a token that was revoked
   * later: each device signs in again. Returns why it refused, or null once it has restored. A refusal changes nothing.
   */
  async restore(snap: Snapshot): Promise<string | null> {
    if (this.deleting()) return "the account is being deleted";
    if (this.count("SELECT COUNT(*) AS n FROM turns WHERE state = 'running'", []) > 0) return "a turn is running";

    // Every table and column is checked against this schema before anything is written, so a backup of another schema is refused whole.
    const known = new Map(this.tableNames().map((table) => [table, this.columnsOf(table)]));
    for (const [table, rows] of Object.entries(snap.tables)) {
      const columns = known.get(table);
      if (!columns) return `the backup has a table this schema lacks: ${table}`;
      for (const row of rows) {
        const extra = Object.keys(row).find((name) => !columns.includes(name));
        if (extra !== undefined) return `the backup has a column this schema lacks: ${table}.${extra}`;
      }
    }

    const at = new Date().toISOString();
    this.db.transaction(() => {
      for (const table of [...known.keys()].reverse()) this.db.run(`DELETE FROM "${table}"`);
      for (const table of known.keys()) {
        for (const row of snap.tables[table] ?? []) {
          const names = Object.keys(row);
          this.db.run(
            `INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
            names.map((name) => valueOf(row[name])),
          );
        }
      }
      this.db.run("UPDATE tokens SET revoked_at = ? WHERE revoked_at IS NULL", [at]);
    });
    await this.arm();
    return null;
  }

  /**
   * One run of key rotation. Re-seals up to `limit` rows whose key is not the active one, under the active key, and pages by rowid
   * so a row that cannot be opened never hides the rows after it. A row that opens under no key is counted and left as it is.
   * Rows already on the active key are never touched, so a run that stops can start again from the rows still due.
   */
  rotateBatch(keyring: Keyring, limit: number): { resealed: number; unreadable: number; remaining: number } {
    const active = keyring.active.id;
    let resealed = 0;
    let unreadable = 0;
    for (const column of SEALED_COLUMNS) {
      let after = 0;
      while (resealed < limit) {
        const rows = this.staleRows(column, active, after, limit - resealed);
        if (rows.length === 0) break;
        after = rows[rows.length - 1].rid;
        this.db.transaction(() => {
          for (const row of rows) {
            const plain = openWith(keyring, row.sealed, row.key_id);
            if (plain === null) {
              unreadable++;
              continue;
            }
            const sealed = sealColumn(keyring, plain);
            this.db.run(`UPDATE ${column.table} SET ${column.sealed} = ?, ${column.keyId} = ? WHERE rowid = ?`, [sealed.sealed, sealed.key_id, row.rid]);
            resealed++;
          }
        });
      }
    }
    if (unreadable > 0) log("error", "key rotation: rows do not open under the keyring", { count: unreadable });
    return { resealed, unreadable, remaining: this.staleCount(active) };
  }

  /** Sealed rows of one column whose key is not `active`, after rowid `after`, oldest first. */
  private staleRows(column: SealedColumnSpec, active: string, after: number, limit: number): StaleRow[] {
    return this.db
      .query(
        `SELECT rowid AS rid, ${column.sealed} AS sealed, ${column.keyId} AS key_id FROM ${column.table}
         WHERE rowid > ? AND ${column.sealed} IS NOT NULL AND ${column.keyId} IS NOT ? ORDER BY rowid LIMIT ?`,
        [after, active, limit],
      )
      .map((row) => {
        const parsed = sealedRow.parse(row);
        return { column, rid: parsed.rid, sealed: new Uint8Array(parsed.sealed), key_id: parsed.key_id };
      });
  }

  /** How many sealed rows in this object still name a key other than `active`. Zero means rotation is done here. */
  private staleCount(active: string): number {
    return SEALED_COLUMNS.reduce((total, column) => {
      const [row] = this.db.query(
        `SELECT COUNT(*) AS n FROM ${column.table} WHERE ${column.sealed} IS NOT NULL AND ${column.keyId} IS NOT ?`,
        [active],
      );
      return total + Number(row.n);
    }, 0);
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

  /**
   * Creates an API token. The plaintext is returned here and nowhere else. The caller has checked the scopes it grants. Null when the
   * user already holds `quota` live API tokens. The count and the insert share one transaction, so two creates cannot both pass.
   */
  async createApiToken(
    userId: string,
    input: { name: string; scopes: Scope[]; expiresInDays?: number },
    quota: number,
  ): Promise<{ token: string; view: TokenView } | null> {
    const now = new Date();
    const expiresAt = input.expiresInDays === undefined ? null : expiresAfter(input.expiresInDays * 24 * 60 * 60, now);
    const minted = await this.mint({ kind: "api", userId, name: input.name, scopes: input.scopes, expiresAt, now });
    return this.db.transaction(() => {
      if (this.count(LIVE_API_TOKENS, [userId, now.toISOString()]) >= quota) return null;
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
    });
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

  /**
   * Inserts a machine with no sandbox yet. "taken" when the user already has a live machine with that name; "quota" when the user
   * already holds `quota` live machines. Deleting a machine frees its slot, since a destroyed machine is not counted.
   */
  insertMachine(userId: string, machine: NewMachine, quota: number): MachineRow | "taken" | "quota" {
    return this.db.transaction(() => {
      if (this.count(LIVE_MACHINES, [userId]) >= quota) return "quota";
      const taken = this.db.query("SELECT 1 FROM machines WHERE user_id = ? AND name = ? AND state IS NOT 'destroyed'", [userId, machine.name]);
      if (taken.length > 0) return "taken";
      this.db.run(
        "INSERT INTO machines (id, user_id, name, provider, connection, image, timeout_minutes) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [machine.id, userId, machine.name, machine.provider, machine.connection, machine.image, machine.timeout_minutes],
      );
      const row = this.machine(userId, machine.id);
      if (!row) throw new Error("a machine that was just inserted is missing");
      return row;
    });
  }

  /** True when one more sandbox may run: fewer than `quota` other machines are running. Read before a sandbox is started. */
  canStartSandbox(userId: string, machineId: string, quota: number): boolean {
    return this.count(RUNNING_MACHINES_EXCEPT, [userId, machineId]) < quota;
  }

  private count(sql: string, params: unknown[]): number {
    const [row] = this.db.query(sql, params);
    return Number(row.n);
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

  /** The sessions on one machine, newest first. */
  sessions(userId: string, machineId: string): SessionView[] {
    return this.db
      .query(`${SELECT_SESSION} WHERE user_id = ? AND machine_id = ? ORDER BY created_at DESC`, [userId, machineId])
      .map((row) => sessionView.parse(row));
  }

  // --- Agent sessions and turns (P4.1). turns.ts runs the pump and holds the rules; these methods store and read. ---

  sessionRow(userId: string, id: string): SessionRow | null {
    const [row] = this.db.query(`${SELECT_SESSION} WHERE user_id = ? AND id = ?`, [userId, id]);
    return row ? sessionRow.parse(row) : null;
  }

  insertSession(userId: string, session: { id: string; machine_id: string; agent: string; model: string | null; policy: string }): SessionRow {
    this.db.run("INSERT INTO agent_sessions (id, user_id, machine_id, agent, model, policy) VALUES (?, ?, ?, ?, ?, ?)", [
      session.id,
      userId,
      session.machine_id,
      session.agent,
      session.model,
      session.policy,
    ]);
    return this.sessionRow(userId, session.id)!;
  }

  /** Whether the session has had a turn, so the next one resumes its conversation rather than starting it. */
  hasTurns(userId: string, sessionId: string): boolean {
    return this.db.query("SELECT 1 FROM turns WHERE user_id = ? AND session = ? LIMIT 1", [userId, sessionId]).length > 0;
  }

  hasRunningTurn(userId: string, sessionId: string): boolean {
    return this.db.query("SELECT 1 FROM turns WHERE user_id = ? AND session = ? AND state = 'running' LIMIT 1", [userId, sessionId]).length > 0;
  }

  /**
   * Records a new running turn and schedules its first pump tick. Refused, without a row, when the session is missing or has ended, or
   * when a turn of it is still running (the same rule the partial unique index keeps).
   */
  async reserveTurn(userId: string, sessionId: string, turn: string, prompt: string, firstTickAt: string): Promise<"ok" | "busy" | "ended" | "missing"> {
    const outcome = this.db.transaction(() => {
      const [session] = this.db.query("SELECT ended_at FROM agent_sessions WHERE user_id = ? AND id = ?", [userId, sessionId]);
      if (!session) return "missing" as const;
      if (session.ended_at !== null) return "ended" as const;
      if (this.hasRunningTurn(userId, sessionId)) return "busy" as const;
      this.db.run("INSERT INTO turns (id, user_id, session, prompt, state) VALUES (?, ?, ?, ?, 'running')", [turn, userId, sessionId, prompt]);
      this.db.run("INSERT INTO jobs (name, due_at) VALUES (?, ?)", [pumpJob(turn), firstTickAt]);
      return "ok" as const;
    });
    await this.rearm();
    return outcome;
  }

  /** Records where a started turn runs: its sandbox, its process, and the log the process writes. */
  startedTurn(userId: string, turn: string, run: { sandbox: string; pid: string; log_path: string }): void {
    this.db.run("UPDATE turns SET sandbox = ?, pid = ?, log_path = ? WHERE user_id = ? AND id = ? AND state = 'running'", [
      run.sandbox,
      run.pid,
      run.log_path,
      userId,
      turn,
    ]);
  }

  /**
   * Ends a turn as failed, with one error event that names the cause, and stops its pump. A turn that already ended is left as it is.
   * `cause` is what the Worker or the pump saw: sandbox_gone, start, exited or pump.
   */
  async failTurn(userId: string, turn: string, cause: string, message: string): Promise<void> {
    this.db.transaction(() => {
      const { changes } = this.db.run("UPDATE turns SET state = 'failed', ended_at = ? WHERE user_id = ? AND id = ? AND state = 'running'", [
        new Date().toISOString(),
        userId,
        turn,
      ]);
      if (changes === 0) return;
      this.appendEvents(userId, turn, [{ kind: "error", code: cause, message }]);
      this.db.run("DELETE FROM jobs WHERE name = ?", [pumpJob(turn)]);
    });
    await this.rearm();
  }

  /** The turn, its session, and its machine, for the pump. Null when the turn is unknown; machine is null once the machine is destroyed. */
  turnContext(turn: string): { user_id: string; turn: TurnRow; agent: string; model: string | null; machine: MachineRow | null } | null {
    const [row] = this.db.query(
      `SELECT t.user_id AS user_id, s.agent AS agent, s.model AS model, s.machine_id AS machine_id,
              t.id AS id, t.session AS session, t.prompt AS prompt, t.state AS state, t.sandbox AS sandbox, t.pid AS pid,
              t.log_path AS log_path, t.read_offset AS read_offset, t.created_at AS created_at, t.ended_at AS ended_at
         FROM turns t JOIN agent_sessions s ON s.id = t.session WHERE t.id = ?`,
      [turn],
    );
    if (!row) return null;
    const machine = this.machine(String(row.user_id), String(row.machine_id));
    return {
      user_id: String(row.user_id),
      turn: turnRow.parse(row),
      agent: String(row.agent),
      model: row.model === null ? null : String(row.model),
      machine,
    };
  }

  /**
   * The events of a session after `after`, oldest first, as stored: the id and the JSON payload. The Worker parses them (StoredEvent), so
   * the value that crosses the object boundary is plain data.
   */
  eventsAfter(userId: string, sessionId: string, after: number): { id: number; payload: string }[] {
    return this.db
      .query("SELECT id, payload FROM events WHERE user_id = ? AND session = ? AND id > ? ORDER BY id", [userId, sessionId, after])
      .map((row) => ({ id: Number(row.id), payload: String(row.payload) }));
  }

  /** The sealed login for an agent's provider, or null when none is saved. Only the Worker opens it, for one turn. */
  subscriptionSealed(userId: string, provider: string): { sealed: Uint8Array; key_id: string | null } | null {
    const [row] = this.db.query("SELECT sealed, key_id FROM subscriptions WHERE user_id = ? AND provider = ?", [userId, provider]);
    return row ? { sealed: new Uint8Array(row.sealed as ArrayBuffer), key_id: row.key_id as string | null } : null;
  }

  /** The connections that hold a token, with the sealed token and the key id that sealed it. For the git setup of a session. */
  gitConnections(userId: string): GitConnectionRow[] {
    return this.db
      .query("SELECT id, connector, details, sealed, sealed_key_id FROM connections WHERE user_id = ? AND sealed IS NOT NULL", [userId])
      .map((row) => ({
        id: String(row.id),
        connector: row.connector as GitConnectionRow["connector"],
        details: row.details === null ? null : String(row.details),
        sealed: new Uint8Array(row.sealed as ArrayBuffer),
        sealed_key_id: row.sealed_key_id === null ? null : String(row.sealed_key_id),
      }));
  }

  /** Pump jobs due at or before `now`, oldest first. */
  dueJobs(now: string): { name: string; failures: number }[] {
    return this.db.query("SELECT name, failures FROM jobs WHERE due_at <= ? ORDER BY due_at", [now]).map((row) => ({
      name: String(row.name),
      failures: Number(row.failures),
    }));
  }

  /** Counts a tick that threw, and moves the job to its next try. Returns the failures in a row. */
  jobFailed(name: string, nextAt: string): number {
    const [row] = this.db.query("UPDATE jobs SET failures = failures + 1, due_at = ? WHERE name = ? RETURNING failures", [nextAt, name]);
    return row ? Number(row.failures) : 0;
  }

  endJob(name: string): void {
    this.db.run("DELETE FROM jobs WHERE name = ?", [name]);
  }

  /**
   * Stores one tick: its events, the offset past its complete lines, and the turn's end if the run exited. All of it is one transaction,
   * so a tick either stores everything or nothing. Events that come once per turn are kept once.
   */
  async commitTick(userId: string, turn: string, tick: { consumed: number; events: NewEvent[]; outcome: "done" | "failed" | null; next: string }): Promise<void> {
    this.db.transaction(() => {
      this.appendEvents(userId, turn, tick.events);
      if (tick.outcome !== null) {
        this.db.run("UPDATE turns SET state = ?, read_offset = read_offset + ?, ended_at = ? WHERE user_id = ? AND id = ? AND state = 'running'", [
          tick.outcome,
          tick.consumed,
          new Date().toISOString(),
          userId,
          turn,
        ]);
        this.db.run("DELETE FROM jobs WHERE name = ?", [pumpJob(turn)]);
      } else {
        this.db.run("UPDATE turns SET read_offset = read_offset + ? WHERE user_id = ? AND id = ?", [tick.consumed, userId, turn]);
        this.db.run("UPDATE jobs SET due_at = ?, failures = 0 WHERE name = ?", [tick.next, pumpJob(turn)]);
      }
    });
    await this.rearm();
  }

  /** Sets the alarm for the earliest due job, or clears it when no job is left. A cleared alarm is how a user with no turn running stops waking. */
  async rearm(): Promise<void> {
    const [row] = this.db.query("SELECT MIN(due_at) AS due FROM jobs");
    if (row?.due) await this.state.storage.setAlarm(Date.parse(String(row.due)));
    else await this.state.storage.deleteAlarm();
  }

  /** Stores events for a turn. The session comes from the turn. An event that comes once per turn is skipped when one is already stored. */
  private appendEvents(userId: string, turn: string, events: NewEvent[]): void {
    const [row] = this.db.query("SELECT session FROM turns WHERE user_id = ? AND id = ?", [userId, turn]);
    if (!row) return;
    for (const event of events) {
      if (ONCE_PER_TURN.has(event.kind) && this.db.query("SELECT 1 FROM events WHERE turn = ? AND kind = ? LIMIT 1", [turn, event.kind]).length > 0) {
        continue;
      }
      this.db.run("INSERT INTO events (user_id, session, turn, kind, payload) VALUES (?, ?, ?, ?, ?)", [
        userId,
        row.session,
        turn,
        event.kind,
        JSON.stringify(event),
      ]);
    }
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
