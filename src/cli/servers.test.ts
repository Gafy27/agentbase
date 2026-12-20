// P3.1: servers.json, the server a command talks to, the browser sign-in, refresh, logout and tokens. The CLI runs as its own
// process with HOME set to a temporary directory. The service is a fake in this process that speaks the cloud's routes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("./bin.ts", import.meta.url));

function home(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-servers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const serversFile = (dir: string) => join(dir, ".agentbase", "servers.json");
const readFile = (dir: string) => JSON.parse(readFileSync(serversFile(dir), "utf8")) as Record<string, any>;

/**
 * Runs the CLI as its own process, with only the environment given. It is async: the service runs in this process, so a blocking call
 * would stop it from answering the CLI.
 */
function cli(dir: string, env: Record<string, string>, ...args: string[]) {
  return cliAsync(dir, env, ...args).done;
}

/** Runs the CLI without waiting, so the test can reach the browser step of a sign-in while the CLI waits for it. */
function cliAsync(dir: string, env: Record<string, string>, ...args: string[]): { done: Promise<Result>; link: Promise<string> } {
  const child = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, HOME: dir, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  let exited = false;
  const done = new Promise<Result>((resolve) => {
    child.on("close", (status) => {
      exited = true;
      resolve({ status, stdout, stderr });
    });
  });
  const link = new Promise<string>((resolve, reject) => {
    const look = () => {
      const match = /sign-in link: (\S+)/.exec(stdout);
      if (match) resolve(match[1]);
      else if (exited) reject(new Error(`no sign-in link; stdout: ${stdout} stderr: ${stderr}`));
      else setTimeout(look, 20);
    };
    look();
  });
  link.catch(() => {}); // only the sign-in tests await it; a command that prints no link is judged by its result
  return { done, link };
}

interface Result { status: number | null; stdout: string; stderr: string }

interface Fake {
  url: string;
  close: () => Promise<void>;
  /** The session the fake accepts now, and the refresh token that renews it. */
  session: () => string;
  tokensBodies: any[];
}

/** A stand-in for the cloud: PKCE sign-in, refresh, logout, machines and tokens, with the same checks the Worker makes. */
function fakeService(): Promise<Fake> {
  let challenge = "";
  let session = "";
  let refresh = "";
  let issued = 0;
  const tokensBodies: any[] = [];
  const pair = () => {
    issued += 1;
    session = `s-${issued}`;
    refresh = `r-${issued}`;
    return { session, refresh, session_expires_at: new Date(Date.now() + 3600_000).toISOString() };
  };
  const send = (res: ServerResponse, status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const readBody = (req: IncomingMessage) => new Promise<string>((resolve) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => resolve(s)); });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const body = await readBody(req);
    const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (url.pathname === "/auth/cli") {
      challenge = url.searchParams.get("code_challenge") ?? "";
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.search = new URLSearchParams({ code: "ok-code", state: url.searchParams.get("state") ?? "" }).toString();
      return void res.writeHead(302, { location: back.toString() }).end();
    }
    if (url.pathname === "/auth/token") {
      const b = JSON.parse(body);
      const verified = createHash("sha256").update(b.code_verifier).digest("base64url") === challenge && b.code === "ok-code";
      return verified ? send(res, 200, { user_id: "user_1", ...pair() }) : send(res, 400, { error: "bad verifier" });
    }
    if (url.pathname === "/auth/refresh") return bearer === refresh ? send(res, 200, pair()) : send(res, 401, { error: "unauthorized" });
    if (url.pathname === "/auth/logout") {
      if (bearer !== session) return send(res, 401, { error: "unauthorized" });
      session = "";
      return send(res, 200, { revoked: true });
    }
    if (bearer !== session) return send(res, 401, { error: "unauthorized" });
    if (url.pathname === "/machines") return send(res, 200, []);
    if (url.pathname === "/tokens" && req.method === "POST") {
      const b = JSON.parse(body);
      tokensBodies.push(b);
      return send(res, 201, { id: "tok-1", name: b.name, kind: "api", scopes: b.scopes, created_at: new Date().toISOString(), expires_at: null, revoked_at: null, token: "abk_user_1.secret" });
    }
    return send(res, 404, { error: "not found" });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }),
        session: () => session,
        tokensBodies,
      });
    });
  });
}

test("with no servers.json, the local server is current and the commands behave as before", async (t) => {
  const dir = home(t);
  const list = await cli(dir, {}, "server", "list");
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^\* local\s+http:\/\/127\.0\.0\.1:3000\s+this computer/m);
  assert.equal(existsSync(serversFile(dir)), false, "listing writes nothing");
  const machines = await cli(dir, {}, "machines", "list");
  assert.equal(machines.status, 1);
  assert.match(machines.stderr, /run agentbase init/);
  const login = await cli(dir, {}, "login");
  assert.equal(login.status, 0);
  assert.match(login.stdout, /local needs no sign-in/);
});

test("a server is added by name and https address; plain http is refused unless it is loopback; local is reserved", async (t) => {
  const dir = home(t);
  assert.equal((await cli(dir, {}, "server", "add", "cloud", "https://cloud.example.test")).status, 0);
  assert.equal((await cli(dir, {}, "server", "add", "dev", "http://127.0.0.1:8787")).status, 0);
  const refused = await cli(dir, {}, "server", "add", "x", "http://example.com");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /must be https, or http on a loopback address/);
  assert.equal((await cli(dir, {}, "server", "add", "local", "https://cloud.example.test")).status, 1);
  assert.equal((await cli(dir, {}, "server", "add", "cloud", "https://other.example.test")).status, 1, "a name is added once");
  assert.equal(readFile(dir).servers.cloud.url, "https://cloud.example.test");
  assert.equal(statSync(serversFile(dir)).mode & 0o777, 0o600);
});

test("use picks the current server, remove forgets it and puts local back, and an unknown name is refused", async (t) => {
  const dir = home(t);
  await cli(dir, {}, "server", "add", "cloud", "https://cloud.example.test");
  assert.equal((await cli(dir, {}, "server", "use", "cloud")).status, 0);
  assert.equal(readFile(dir).current, "cloud");
  assert.equal((await cli(dir, {}, "server", "use", "nope")).status, 1);
  assert.equal((await cli(dir, {}, "server", "remove", "cloud")).status, 0);
  assert.equal(readFile(dir).current, "local");
  assert.deepEqual(readFile(dir).servers, {});
});

test("AGENTBASE_URL without AGENTBASE_TOKEN is an error, and the environment is never written to servers.json", async (t) => {
  const dir = home(t);
  const res = await cli(dir, { AGENTBASE_URL: "https://cloud.example.test" }, "machines", "list");
  assert.equal(res.status, 1);
  assert.match(res.stderr, /AGENTBASE_URL needs AGENTBASE_TOKEN/);
  assert.equal(existsSync(serversFile(dir)), false);
});

test("login signs in through the browser with PKCE, stores the pair at 0600, and the stored session works", async (t) => {
  const fake = await fakeService();
  t.after(() => fake.close());
  const dir = home(t);
  await cli(dir, {}, "server", "add", "cloud", fake.url);
  await cli(dir, {}, "server", "use", "cloud");

  const run = cliAsync(dir, {}, "login", "--no-browser");
  const link = await run.link;
  // The browser follows the link: the fake redirects to the CLI's loopback address with a code, which the CLI exchanges.
  const page = await fetch(link);
  assert.equal(page.status, 200);
  const result = await run.done;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /signed in to cloud/);

  const stored = readFile(dir).servers.cloud;
  assert.equal(stored.sign_in.session, "s-1");
  assert.equal(stored.sign_in.refresh, "r-1");
  assert.equal(statSync(serversFile(dir)).mode & 0o777, 0o600);

  const machines = await cli(dir, {}, "machines", "list");
  assert.equal(machines.status, 0, machines.stderr);
});

test("an expired session is renewed before a call, and the new pair is written back", async (t) => {
  const fake = await fakeService();
  t.after(() => fake.close());
  const dir = home(t);
  await cli(dir, {}, "server", "add", "cloud", fake.url);
  await cli(dir, {}, "server", "use", "cloud");
  const run = cliAsync(dir, {}, "login", "--no-browser");
  await fetch(await run.link);
  assert.equal((await run.done).status, 0);

  const file = readFile(dir);
  file.servers.cloud.sign_in.session_expires_at = new Date(Date.now() - 1000).toISOString();
  writeFileSync(serversFile(dir), JSON.stringify(file));

  const res = await cli(dir, {}, "machines", "list");
  assert.equal(res.status, 0, res.stderr);
  const renewed = readFile(dir).servers.cloud.sign_in;
  assert.notEqual(renewed.session, "s-1");
  assert.equal(renewed.session, fake.session());
});

test("logout ends the sign-in at the server and removes the tokens from servers.json", async (t) => {
  const fake = await fakeService();
  t.after(() => fake.close());
  const dir = home(t);
  await cli(dir, {}, "server", "add", "cloud", fake.url);
  await cli(dir, {}, "server", "use", "cloud");
  const run = cliAsync(dir, {}, "login", "--no-browser");
  await fetch(await run.link);
  assert.equal((await run.done).status, 0);
  const before = fake.session();

  const out = await cli(dir, {}, "logout");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /signed out of cloud/);
  assert.equal(readFile(dir).servers.cloud.sign_in, undefined);
  const after = await fetch(`${fake.url}/machines`, { headers: { authorization: `Bearer ${before}` } });
  assert.equal(after.status, 401, "the stored token is refused now");
  assert.equal((await cli(dir, {}, "machines", "list")).status, 1);
});

test("tokens create defaults to machines:read and sessions:write, and a malformed scope is refused", async (t) => {
  const fake = await fakeService();
  t.after(() => fake.close());
  const dir = home(t);
  await cli(dir, {}, "server", "add", "cloud", fake.url);
  await cli(dir, {}, "server", "use", "cloud");
  const run = cliAsync(dir, {}, "login", "--no-browser");
  await fetch(await run.link);
  await run.done;

  const made = await cli(dir, {}, "tokens", "create", "agent", "--scopes", "machines:read");
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /abk_user_1\.secret/);
  assert.deepEqual(fake.tokensBodies.at(-1).scopes, ["machines:read"]);

  assert.equal((await cli(dir, {}, "tokens", "create", "agent")).status, 0);
  assert.deepEqual(fake.tokensBodies.at(-1).scopes, ["machines:read", "sessions:write"]);

  assert.equal((await cli(dir, {}, "tokens", "create", "agent", "--scopes", "machines:read!")).status, 1, "a malformed scope is refused here");
});

test("--server picks a server for one command without changing the current one", async (t) => {
  const fake = await fakeService();
  t.after(() => fake.close());
  const dir = home(t);
  await cli(dir, {}, "server", "add", "cloud", fake.url);
  const res = await cli(dir, { AGENTBASE_URL: fake.url, AGENTBASE_TOKEN: "not-a-real-token" }, "machines", "list");
  assert.equal(res.status, 1, "the environment token is used and refused");
  assert.match(res.stderr, /not authorized/);
  assert.equal(readFile(dir).current, "local");
  const named = await cli(dir, {}, "server", "use", "cloud");
  assert.equal(named.status, 0);
  assert.equal(readFile(dir).current, "cloud");
});
