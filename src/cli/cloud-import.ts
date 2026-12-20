// `cloud import [--dry-run]` (P3.3): copies this computer's account into the signed-in cloud server. It reads config.json and
// agentbase.db and writes neither. Every sealed value is opened with the local sealKey before any request is made, so a wrong key
// stops the command with nothing sent. What the cloud does not offer is listed and left out. The plaintext goes once, in POST /import,
// over HTTPS, and only after a yes. The server's own lists say what it offers (GET /sandbox-providers, /agents, /connectors).

import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";
import { loadConfig } from "../config.ts";
import { open as openDatabase } from "../adapters/sqlite-node.ts";
import { open as openSealed, VaultKey } from "../credentials/vault.ts";
import { ConnectionName, SandboxId } from "../sandbox/record.ts";
import { ConnectionAccess, Json } from "../storage/entities.ts";
import { many, type Db } from "../storage/store.ts";
import { api } from "./api.ts";
import { CliError, configPath } from "./config.ts";
import { settings } from "./servers.ts";

/** The tables an import copies. The server's report names rows the same way. */
const KINDS = ["machines", "sandbox_connections", "subscriptions", "connections"] as const;
const Kind = z.enum(KINDS);
type Kind = z.infer<typeof Kind>;

// --- The local rows, as agentbase.db holds them. A row that does not fit its schema stops the command before anything is sent. ---

const Bytes = z.instanceof(Uint8Array);
const UserId = z.object({ id: z.string() });
const LocalMachine = z.object({
  name: SandboxId,
  provider: z.string().min(1),
  connection: ConnectionName.nullable(),
  image: z.string().nullable(),
  timeout_minutes: z.number().int(),
});
const LocalKey = z.object({ provider: z.string().min(1), name: ConnectionName, sealed: Bytes });
const LocalLogin = z.object({ provider: z.string().min(1), sealed: Bytes, expires_at: z.string() });
const LocalConnection = z.object({
  connector: z.string().min(1),
  account: z.string(),
  sealed: Bytes.nullable(),
  details: Json.nullable(),
  access: ConnectionAccess,
  broken: z.string().nullable(),
  expires_at: z.string().nullable(),
  renewal: Bytes.nullable(),
});

/** The server's answer to POST /import: each row it wrote, and each it skipped because the account already holds it. */
const ImportReport = z.object({
  imported: z.array(z.object({ kind: Kind, name: z.string() })),
  skipped: z.array(z.object({ kind: Kind, name: z.string() })),
});

/** The rows POST /import takes, with their values as plaintext. */
interface Body {
  machines: { name: string; provider: string; connection: string | null; image: string | null; timeout_minutes: number }[];
  sandbox_connections: { provider: string; name: string; key: string }[];
  subscriptions: { provider: string; credentials: string; expires_at: string }[];
  connections: { connector: string; account: string; details: unknown; access: "read" | "write"; key: string; expires_at: string | null; renewal: string | null }[];
}

/** A row that is not sent, and why. */
interface Left { kind: Kind; name: string; reason: string }

/** The local rows, with every sealed value opened. */
interface Local {
  machines: z.infer<typeof LocalMachine>[];
  keys: { provider: string; name: string; key: string }[];
  logins: { provider: string; expires_at: string; credentials: string }[];
  connections: { connector: string; account: string; access: "read" | "write"; broken: string | null; expires_at: string | null; details: unknown; key: string | null; renewal: string | null }[];
}

/** What the server offers: its sandbox providers, its agent logins' providers, and its connectors. */
interface Offered { providers: Set<string>; logins: Set<string>; connectors: Set<string> }

// A row's name in the list and the report: a provider's key is named provider/name, a connection connector/account.
const machineName = (row: { name: string }) => row.name;
const keyName = (row: { provider: string; name: string }) => `${row.provider}/${row.name}`;
const connectionName = (row: { connector: string; account: string }) => `${row.connector}/${row.account}`;

/**
 * Reads the local account, read only. Every sealed value is opened here, so a wrong sealKey stops the command before any request.
 * Sessions, turns, events and device machines are not read: a device has a token, not a sandbox.
 */
function readLocal(db: Db, sealKey: Buffer, path: string): Local {
  const [user] = many(db, UserId, "SELECT id FROM users");
  if (!user) throw new CliError(`${path} has no user row: run agentbase init`);
  const unseal = (sealed: Uint8Array, what: string): string => {
    try {
      return openSealed(sealKey, Buffer.from(sealed));
    } catch {
      throw new CliError(`cannot open the ${what}: the sealKey in ${path} did not seal it. Nothing was sent.`);
    }
  };
  const machines = many(db, LocalMachine, "SELECT name, provider, connection, image, timeout_minutes FROM machines WHERE user_id = ? AND state IS NOT 'destroyed' AND device_token_hash IS NULL", [user.id]);
  const keys = many(db, LocalKey, "SELECT provider, name, sealed FROM sandbox_connections WHERE user_id = ?", [user.id]);
  const logins = many(db, LocalLogin, "SELECT provider, sealed, expires_at FROM subscriptions WHERE user_id = ?", [user.id]);
  const connections = many(db, LocalConnection, "SELECT connector, account, sealed, details, access, broken, expires_at, renewal FROM connections WHERE user_id = ?", [user.id]);
  return {
    machines,
    keys: keys.map((row) => ({ provider: row.provider, name: row.name, key: unseal(row.sealed, `provider key ${keyName(row)}`) })),
    logins: logins.map((row) => ({ provider: row.provider, expires_at: row.expires_at, credentials: unseal(row.sealed, `${row.provider} login`) })),
    connections: connections.map((row) => ({
      connector: row.connector,
      account: row.account,
      access: row.access,
      broken: row.broken,
      expires_at: row.expires_at,
      details: row.details,
      key: row.sealed === null ? null : unseal(row.sealed, `${connectionName(row)} connection`),
      renewal: row.renewal === null ? null : unseal(row.renewal, `${connectionName(row)} renewal`),
    })),
  };
}

/** Splits the local rows into what the server takes, with plaintext, and what it does not take, with the reason. */
function planOf(local: Local, offered: Offered, target: string): { body: Body; left: Left[] } {
  const body: Body = { machines: [], sandbox_connections: [], subscriptions: [], connections: [] };
  const left: Left[] = [];
  const unoffered = (provider: string) => `${provider} is not offered by ${target}`;

  for (const m of local.machines) {
    if (offered.providers.has(m.provider)) body.machines.push({ name: m.name, provider: m.provider, connection: m.connection, image: m.image, timeout_minutes: m.timeout_minutes });
    else left.push({ kind: "machines", name: machineName(m), reason: unoffered(m.provider) });
  }
  for (const k of local.keys) {
    if (offered.providers.has(k.provider)) body.sandbox_connections.push({ provider: k.provider, name: k.name, key: k.key });
    else left.push({ kind: "sandbox_connections", name: keyName(k), reason: unoffered(k.provider) });
  }
  for (const l of local.logins) {
    if (offered.logins.has(l.provider)) body.subscriptions.push({ provider: l.provider, credentials: l.credentials, expires_at: l.expires_at });
    else left.push({ kind: "subscriptions", name: l.provider, reason: unoffered(l.provider) });
  }
  for (const c of local.connections) {
    const name = connectionName(c);
    if (!offered.connectors.has(c.connector)) left.push({ kind: "connections", name, reason: unoffered(c.connector) });
    else if (c.broken !== null) left.push({ kind: "connections", name, reason: "marked broken here: sign in again on this computer first" });
    else if (c.key === null) left.push({ kind: "connections", name, reason: "has no key to copy" });
    else body.connections.push({ connector: c.connector, account: c.account, details: c.details, access: c.access, key: c.key, expires_at: c.expires_at, renewal: c.renewal });
  }
  return { body, left };
}

/** Reads one yes or no from the terminal. End of input is no, so a script that answers nothing sends nothing. */
function askYes(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.once("close", () => resolve(false));
    rl.question(question, (answer) => {
      resolve(/^y(es)?$/i.test(answer.trim()));
      rl.close();
    });
  });
}

/**
 * Copies the local account to the selected cloud server. `confirm` is asked before anything is sent; `dryRun` stops after the list.
 * Output names each row and never prints a value.
 */
export async function runImport({ dryRun, confirm }: { dryRun: boolean; confirm: (question: string) => Promise<boolean> }): Promise<void> {
  const path = configPath();
  if (!existsSync(path)) throw new CliError(`no config at ${path}: run agentbase init`);
  const config = loadConfig(path);
  if (!config.sealKey) throw new CliError(`${path} has no sealKey: run agentbase init`);
  if (!existsSync(config.dbFile)) throw new CliError(`no database at ${config.dbFile}: run agentbase init`);

  // Read and opened first: a wrong sealKey stops here, before settings() can renew a session or any request is made.
  const db = openDatabase(config.dbFile);
  let local: Local;
  try {
    local = readLocal(db, VaultKey.parse(config.sealKey), path);
  } finally {
    db.close();
  }

  const target = await settings();
  if (target.local) throw new CliError("cloud import copies into a cloud server: sign in to one, then server use NAME or pass --server NAME");
  if (new URL(target.url).protocol !== "https:") throw new CliError(`cloud import sends secrets, so ${target.url} must be an https address`);

  const named = z.array(z.object({ name: z.string() }));
  const offered: Offered = {
    providers: new Set((await api("GET", "/sandbox-providers", named)).map((p) => p.name)),
    logins: new Set((await api("GET", "/agents", z.array(z.object({ provider: z.string() })))).map((a) => a.provider)),
    connectors: new Set((await api("GET", "/connectors", z.object({ connectors: named }))).connectors.map((c) => c.name)),
  };
  const { body, left } = planOf(local, offered, target.url);

  const sent: { kind: Kind; name: string }[] = [
    ...body.machines.map((r) => ({ kind: "machines" as const, name: machineName(r) })),
    ...body.sandbox_connections.map((r) => ({ kind: "sandbox_connections" as const, name: keyName(r) })),
    ...body.subscriptions.map((r) => ({ kind: "subscriptions" as const, name: r.provider })),
    ...body.connections.map((r) => ({ kind: "connections" as const, name: connectionName(r) })),
  ];
  for (const item of sent) console.log(`will send ${item.kind} ${item.name}`);
  for (const item of left) console.log(`not sent: ${item.kind} ${item.name}: ${item.reason}`);
  if (sent.length === 0) return void console.log("nothing to send");
  if (dryRun) return void console.log("dry run: nothing was sent");

  if (!(await confirm(`send ${sent.length} rows to ${target.name} (${target.url}) in plaintext over HTTPS? [y/N] `))) {
    throw new CliError("not sent: answer y to send");
  }
  const report = await api("POST", "/import", ImportReport, { body });
  for (const item of report.imported) console.log(`imported ${item.kind} ${item.name}`);
  for (const item of report.skipped) console.log(`skipped ${item.kind} ${item.name}: already in the cloud`);
  console.log(`${report.imported.length} imported, ${report.skipped.length + left.length} not copied`);
}

/** `cloud import [--dry-run]`: the command table's entry. */
export async function cloudImport(args: string[]): Promise<void> {
  await runImport({ dryRun: args.includes("--dry-run"), confirm: askYes });
}
