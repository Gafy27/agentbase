// The servers this CLI talks to (P3.1). `local` is the server that config.json describes, and it always exists. Any other server is
// a name, an https address and, after `login`, a sign-in, all kept in servers.json (mode 0600) in the data directory. AGENTBASE_URL with
// AGENTBASE_TOKEN wins over the file for one call, and is never written to it.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import { Config, loadConfig } from "../config.ts";
import { CliError, configPath, describeError } from "./config.ts";

export const LOCAL = "local";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** A server's name: what `server use` and `--server` take. */
export const ServerName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "a server name: lowercase letters, digits and dashes");

/** A server's address. Only a loopback address may be plain http: a sign-in and a token must not travel in clear text. */
export const ServerUrl = z
  .url()
  .refine((raw) => {
    const { protocol, hostname } = new URL(raw);
    return protocol === "https:" || (protocol === "http:" && LOOPBACK.has(hostname));
  }, "must be https, or http on a loopback address")
  .transform((raw) => raw.replace(/\/+$/, ""));

/** A session and the refresh token that renews it, as /auth/token and /auth/refresh return them. */
export const SignIn = z.object({
  session: z.string().min(1),
  refresh: z.string().min(1),
  session_expires_at: z.iso.datetime({ offset: true }),
});
export type SignIn = z.infer<typeof SignIn>;

const ServerEntry = z.object({ url: ServerUrl, sign_in: SignIn.optional() });
export type ServerEntry = z.infer<typeof ServerEntry>;

/** servers.json. A file that is missing reads as: no servers, and `local` current. */
const ServersFile = z.object({
  current: ServerName.default(LOCAL),
  servers: z.record(ServerName, ServerEntry).default({}),
});
export type ServersFile = z.infer<typeof ServersFile>;

/** The environment that picks a server for one call. AGENTBASE_TOKEN without AGENTBASE_URL is ignored. */
const EnvServer = z.object({ AGENTBASE_URL: ServerUrl.optional(), AGENTBASE_TOKEN: z.string().min(1).optional() });

/** The server named by `--server` for this process, set by the command table before any command runs. */
let chosen: string | undefined;
export function chooseServer(name: string): void {
  chosen = ServerName.parse(name);
}

const serversPath = () => join(dirname(configPath()), "servers.json");
/** The config for timeouts and the local address: the file when `init` wrote it, else the defaults. */
export const configOrDefault = (): Config => (existsSync(configPath()) ? loadConfig(configPath()) : Config.parse({}));
const localUrl = (config: Config) => `http://${config.host}:${config.port}`;

export function readServers(): ServersFile {
  const path = serversPath();
  if (!existsSync(path)) return ServersFile.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new CliError(`${path} is not valid JSON`);
  }
  return ServersFile.parse(raw);
}

export function writeServers(file: ServersFile): void {
  const path = serversPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(ServersFile.parse(file), null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** The server a command talks to: --server, else the current one. */
export function selectedName(file: ServersFile): string {
  return chosen ?? file.current;
}

export function entryOf(file: ServersFile, name: string): ServerEntry {
  const entry = file.servers[name];
  if (!entry) throw new CliError(`no server named ${name}: agentbase server list`);
  return entry;
}

/** The address, token and config for one call. Local needs config.json from `init`; a sign-in server refreshes an expired session first. */
export interface Settings {
  name: string;
  url: string;
  token: string;
  config: Config;
  local: boolean;
}

function localSettings(name: string): Settings {
  const path = configPath();
  if (!existsSync(path)) throw new CliError(`no config at ${path}: run agentbase init`);
  const config = loadConfig(path);
  if (!config.token) throw new CliError(`${path} has no token: run agentbase init`);
  return { name, url: localUrl(config), token: config.token, config, local: true };
}

export async function settings(): Promise<Settings> {
  const env = EnvServer.parse(process.env);
  if (env.AGENTBASE_URL) {
    if (!env.AGENTBASE_TOKEN) throw new CliError("AGENTBASE_URL needs AGENTBASE_TOKEN: set both, or neither");
    return { name: "environment", url: env.AGENTBASE_URL, token: env.AGENTBASE_TOKEN, config: configOrDefault(), local: false };
  }
  const file = readServers();
  const name = selectedName(file);
  if (name === LOCAL) return localSettings(name);
  const entry = entryOf(file, name);
  if (!entry.sign_in) throw new CliError(`not signed in to ${name}: agentbase login --server ${name}`);
  const signIn = await freshSignIn(name, entry, file);
  return { name, url: entry.url, token: signIn.session, config: configOrDefault(), local: false };
}

/** The sign-in as it is now. An expired session is renewed with the refresh token, and the new pair is written back to servers.json. */
export async function freshSignIn(name: string, entry: ServerEntry, file: ServersFile): Promise<SignIn> {
  const current = entry.sign_in;
  if (!current) throw new CliError(`not signed in to ${name}: agentbase login --server ${name}`);
  if (Date.parse(current.session_expires_at) > Date.now()) return current;
  const res = await fetch(`${entry.url}/auth/refresh`, { method: "POST", headers: { authorization: `Bearer ${current.refresh}` } }).catch(() => {
    throw new CliError(`cannot reach ${entry.url} to renew the sign-in: check the address with agentbase server list`);
  });
  if (res.status === 401) throw new CliError(`the sign-in to ${name} has ended: agentbase login --server ${name}`);
  if (!res.ok) throw new CliError(`renewing the sign-in to ${name} failed (HTTP ${res.status})`);
  entry.sign_in = SignIn.parse(await res.json());
  writeServers(file);
  return entry.sign_in;
}

/** Ends the sign-in at the server if it can be reached, then forgets it here. Returns what happened, for the caller to print. */
export async function revokeSignIn(name: string, entry: ServerEntry, file: ServersFile): Promise<string> {
  if (!entry.sign_in) return `not signed in to ${name}`;
  let note = `signed out of ${name}`;
  try {
    const live = await freshSignIn(name, entry, file);
    const res = await fetch(`${entry.url}/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${live.session}` } });
    if (!res.ok) note = `${name}: the server did not end the sign-in (HTTP ${res.status}); it stays valid until it expires`;
  } catch (err) {
    note = `${name}: signed out here only, the server was not told: ${describeError(err)}`;
  }
  delete entry.sign_in;
  writeServers(file);
  return note;
}

// --- Browser sign-in (PKCE, RFC 7636 and RFC 8252). The CLI listens on 127.0.0.1 on a free port; the server sends the browser to
// the server's sign-in form with that address, and the server sends the browser back to it with a code. The verifier never leaves this process except
// to the token exchange. ---

const Callback = z.object({
  code: z.string().min(1).max(2048).optional(),
  state: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

const PAGE = "<!doctype html><meta charset=utf-8><title>agentbase</title><p>Signed in. You can close this tab and return to the terminal.</p>";

/** Waits for the browser to come back to /callback with the state this sign-in made. Other requests are answered and ignored. */
function receiveCode(state: string, waitMs: number, onListening: (redirectUri: string) => void): Promise<{ code: string; redirectUri: string }> {
  return new Promise((resolve, reject) => {
    let redirectUri = "";
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") return void res.writeHead(404).end();
      const reply = Callback.safeParse(Object.fromEntries(url.searchParams));
      if (!reply.success || reply.data.state !== state) return void res.writeHead(400).end("this sign-in was not started by agentbase");
      if (reply.data.error) {
        res.writeHead(400).end("sign-in was not completed");
        return settle(() => reject(new CliError(`sign-in was not completed: ${reply.data.error_description ?? reply.data.error}`)));
      }
      if (!reply.data.code) return void res.writeHead(400).end("no code");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
      settle(() => resolve({ code: reply.data.code!, redirectUri }));
    });
    const timer = setTimeout(() => settle(() => reject(new CliError(`sign-in was not finished within ${waitMs / 1000} seconds: run agentbase login again`))), waitMs);
    const settle = (done: () => void) => {
      clearTimeout(timer);
      server.closeAllConnections();
      server.close();
      done();
    };
    server.on("error", (err) => settle(() => reject(new CliError(`cannot listen on 127.0.0.1 for the sign-in: ${err.message}`))));
    server.listen(0, "127.0.0.1", () => {
      redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
      onListening(redirectUri);
    });
  });
}

/** Opens a URL in the browser. Best effort: the address is printed too, so a browser that does not open costs nothing. */
function openBrowser(url: string): void {
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  spawn(command, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

/** Signs in to a server in the browser. Resolves with the session and refresh token; the caller stores them. */
export async function browserSignIn(base: string, { openIt }: { openIt: boolean }): Promise<SignIn> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  const waitMs = configOrDefault().timeouts.signInSeconds * 1000;
  const { code, redirectUri } = await receiveCode(state, waitMs, (uri) => {
    const start = new URL("/auth/cli", base);
    start.search = new URLSearchParams({ redirect_uri: uri, code_challenge: challenge, code_challenge_method: "S256", state }).toString();
    console.log(`sign-in link: ${start}`);
    if (openIt) openBrowser(start.toString());
    console.log(`waiting for the browser to finish, up to ${waitMs / 1000} seconds`);
  });
  const res = await fetch(`${base}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: redirectUri }),
  }).catch(() => {
    throw new CliError(`cannot reach ${base} to finish the sign-in`);
  });
  if (!res.ok) throw new CliError(`sign-in was refused by ${base} (HTTP ${res.status}): try again`);
  return SignIn.parse(await res.json());
}
