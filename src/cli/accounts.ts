// The server commands (`server add|use|list|remove`), the sign-in commands (`login`, `logout`) and the API tokens (`tokens create|list|revoke`).
// Each is a few lines over servers.ts and the API client.

import { z } from "zod";
import { api } from "./api.ts";
import { columns, flag, need } from "./args.ts";
import { CliError } from "./config.ts";
import { configOrDefault, entryOf, LOCAL, passwordSignIn, readServers, revokeSignIn, selectedName, ServerName, ServerUrl, writeServers, type ServersFile } from "./servers.ts";
import { passwordFromInput } from "./password.ts";

// --- Servers ---

/** `server add <name> <url>`: a named https address. `local` is the server config.json describes, so it is not added. */
export async function serverAdd(args: string[]): Promise<void> {
  const name = ServerName.parse(need(args[0], "server name"));
  if (name === LOCAL) throw new CliError(`${LOCAL} is the server config.json describes: it always exists`);
  const url = ServerUrl.parse(need(args[1], "server address"));
  const file = readServers();
  if (file.servers[name]) throw new CliError(`server ${name} exists: agentbase server remove ${name} first`);
  file.servers[name] = { url };
  writeServers(file);
  console.log(`server ${name} added at ${url}: agentbase server use ${name}, then agentbase login`);
}

/** `server use <name>`: makes a server the one commands talk to. */
export async function serverUse(args: string[]): Promise<void> {
  const name = ServerName.parse(need(args[0], "server name"));
  const file = readServers();
  if (name !== LOCAL && !file.servers[name]) throw new CliError(`no server named ${name}: agentbase server list`);
  file.current = name;
  writeServers(file);
  console.log(`now using ${name}`);
}

/** `server list`: local and each added server, the current one marked, and whether each is signed in. Tokens are never printed. */
export async function serverList(): Promise<void> {
  const file = readServers();
  const current = selectedName(file);
  const local = configOrDefault();
  const rows: [string, string, string][] = [[LOCAL, `http://${local.host}:${local.port}`, "this computer"]];
  for (const [name, entry] of Object.entries(file.servers)) {
    rows.push([name, entry.url, entry.sign_in ? `signed in until ${entry.sign_in.session_expires_at}` : "not signed in"]);
  }
  for (const [name, url, state] of rows) console.log(`${name === current ? "*" : " "} ${columns([name, url, state])}`);
}

/** `server remove <name>`: ends the sign-in there, if any, and forgets the server. `local` cannot be removed. */
export async function serverRemove(args: string[]): Promise<void> {
  const name = ServerName.parse(need(args[0], "server name"));
  if (name === LOCAL) throw new CliError(`${LOCAL} cannot be removed: it always exists`);
  const file = readServers();
  const entry = entryOf(file, name);
  const note = await revokeSignIn(name, entry, file);
  delete file.servers[name];
  if (file.current === name) file.current = LOCAL;
  writeServers(file);
  console.log(`${note}\nremoved server ${name}`);
}

// --- Sign-in ---

/** `login`: signs in to the current server (or --server) with the owner's password. Local needs no sign-in. */
export async function signIn(): Promise<void> {
  const file: ServersFile = readServers();
  const name = selectedName(file);
  if (name === LOCAL) return void console.log("local needs no sign-in: its token is in config.json");
  const entry = entryOf(file, name);
  const password = await passwordFromInput(`${name} owner password: `);
  if (password === "") throw new CliError("no password was given");
  entry.sign_in = await passwordSignIn(entry.url, password);
  writeServers(file);
  console.log(`signed in to ${name}; the session lasts until ${entry.sign_in.session_expires_at}`);
}

/** `logout`: ends the sign-in to the current server (or --server) and removes its tokens from servers.json. */
export async function signOut(): Promise<void> {
  const file = readServers();
  const name = selectedName(file);
  if (name === LOCAL) throw new CliError(`${LOCAL} has no sign-in to end: its token is in config.json`);
  const entry = entryOf(file, name);
  console.log(await revokeSignIn(name, entry, file));
}

// --- API tokens (P1.2): what `tokens` creates, lists and revokes on the current server. The server checks the scope names. ---

/** A scope's shape, such as machines:read. The server knows the list and refuses a name it does not hold. */
const Scope = z.string().regex(/^[a-z]+(:[a-z]+)?$/, "a scope such as machines:read");
const DEFAULT_SCOPES = "machines:read,sessions:write";

const TokenView = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  scopes: z.array(z.string()),
  created_at: z.string(),
  expires_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
});
const Created = TokenView.extend({ token: z.string().min(1) });

/** `tokens create <name> [--scopes a,b] [--expires-in-days N]`: prints the token once. The default scopes exclude admin. */
export async function tokensCreate(args: string[]): Promise<void> {
  const name = need(args[0], "token name");
  const scopes = z.array(Scope).min(1).parse((flag(args, "--scopes") ?? DEFAULT_SCOPES).split(",").map((s) => s.trim()));
  const days = flag(args, "--expires-in-days");
  const expires = days === undefined ? undefined : z.coerce.number().int().min(1).max(365).parse(days);
  const made = await api("POST", "/tokens", Created, { body: { name, scopes, expires_in_days: expires } });
  console.log(`token ${made.name} created with ${made.scopes.join(",")}; it is shown once, copy it now:\n${made.token}`);
}

export async function tokensList(): Promise<void> {
  const { tokens } = await api("GET", "/tokens", z.object({ tokens: z.array(TokenView) }));
  if (tokens.length === 0) console.log("no tokens yet: agentbase tokens create <name>");
  for (const t of tokens) console.log(columns([t.id, t.name, t.scopes.join(","), t.revoked_at ? "revoked" : t.expires_at ?? "never expires"]));
}

/** `tokens revoke <id>`: the token stops working at once. */
export async function tokensRevoke(args: string[]): Promise<void> {
  const id = need(args[0], "token id");
  await api("DELETE", `/tokens/${encodeURIComponent(id)}`, z.unknown());
  console.log(`revoked ${id}`);
}
