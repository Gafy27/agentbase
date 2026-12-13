// The direct GitHub path (docs/tokens-on-demand.md). The gateway mints narrowed tokens on request; git and gh talk to a stand-in
// GitHub. The stand-in is local: it checks the token it was given, as GitHub would, but it is not GitHub. Each claim it supports is
// marked as proved here, and the claims that need the real service are listed in the doc rather than asserted here.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { Config } from "../../config.ts";
import { createGateway } from "../../gateway/core.ts";
import { endSession } from "../../gateway/sessions.ts";
import { listen, request } from "../../gateway/test-http.ts";
import { createMachine, mintPlaceholder, saveToolConnection } from "../../storage/store.ts";
import { tempDb } from "../../test-db.ts";
import githubDefinition from "./definition.ts";
import { githubHooks } from "./hooks.ts";
import { GIT_HELPER_SOURCE, GH_WRAPPER_SOURCE, HELPER_DIR, TOKEN_PATH } from "./sandbox-files.ts";

const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const SECRET = randomBytes(32);
const HOUR_MS = 60 * 60_000;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });

interface Minted { token: string; installation: number; repositories: string[]; permissions: Record<string, string>; expires: number; revoked: boolean }

/** A stand-in for GitHub's API and its git smart HTTP service. Records what it was asked and refuses what GitHub would refuse. */
async function standIn(root: string) {
  const minted: Minted[] = [];
  const mintRequests: { repositories?: string[]; permissions?: Record<string, string> }[] = [];
  const api = http.createServer(async (req, res) => {
    const body = await readAll(req);
    if (req.method === "POST" && /\/app\/installations\/\d+\/access_tokens$/.test(req.url ?? "")) {
      const [head, claims, sig] = (req.headers.authorization ?? "").replace("Bearer ", "").split(".");
      if (!verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), createPublicKey(publicKey), Buffer.from(sig ?? "", "base64url"))) return reply(res, 401, {});
      const installation = Number(/installations\/(\d+)/.exec(req.url ?? "")![1]);
      if (installation === 999) return reply(res, 404, { message: "Not Found" });
      const asked = JSON.parse(body.toString("utf8")) as { repositories: string[]; permissions: Record<string, string> };
      mintRequests.push(asked);
      const expires = Date.now() + HOUR_MS;
      const token = `ghs_${minted.length + 1}`;
      const repositories = asked.repositories.map((name) => `acme/${name}`);
      minted.push({ token, installation, repositories, permissions: asked.permissions, expires, revoked: false });
      return reply(res, 201, {
        token, expires_at: new Date(expires).toISOString(), permissions: asked.permissions, repositories: repositories.map((full_name) => ({ full_name })),
      });
    }
    if (req.method === "DELETE" && req.url === "/installation/token") {
      const record = findToken(req.headers.authorization);
      if (!record) return reply(res, 401, {});
      record.revoked = true;
      res.writeHead(204).end();
      return;
    }
    reply(res, 404, {});
  });
  const git = http.createServer(async (req, res) => {
    let body = await readAll(req);
    if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
    const url = new URL(req.url ?? "/", "http://git");
    const match = /^\/(acme\/[^/]+)\.git\//.exec(url.pathname);
    if (!match) return reply(res, 404, {});
    const repository = match[1]!;
    const record = findToken(req.headers.authorization);
    if (!record || record.revoked || Date.now() >= record.expires) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="stand-in"' }).end();
      return;
    }
    if (!record.repositories.includes(repository)) return reply(res, 403, { message: "the token was not minted for this repository" });
    const writes = url.pathname.endsWith("git-receive-pack") || url.searchParams.get("service") === "git-receive-pack";
    if (writes && record.permissions.contents !== "write") return reply(res, 403, { message: "the token cannot write contents" });
    // The branch rule is GitHub's ruleset in production. The stand-in only mimics it so that a push to main is refused on the wire.
    if (writes && body.toString("latin1").includes(" refs/heads/main")) return reply(res, 403, { message: "refused: main is protected" });
    await cgi(root, req, url, body, res);
  });
  const apiUrl = await listen(api);
  const gitUrl = await listen(git);
  const close = () => { for (const s of [api, git]) { s.close(); s.closeAllConnections(); } };
  return { apiUrl, gitUrl, minted, mintRequests, close };

  function findToken(authorization: string | undefined) {
    const token = /^(?:Basic .*|Bearer .*)$/.test(authorization ?? "") ? basicPassword(authorization!) : undefined;
    return minted.find((m) => m.token === token);
  }
}

const basicPassword = (authorization: string) => {
  if (authorization.startsWith("Bearer ")) return authorization.slice("Bearer ".length);
  return Buffer.from(authorization.replace("Basic ", ""), "base64").toString("utf8").split(":").slice(1).join(":");
};

function readAll(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

const reply = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** git http-backend, run as CGI: the smart HTTP service for the stand-in's repositories. */
function cgi(root: string, req: http.IncomingMessage, url: URL, body: Buffer, res: http.ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH!, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", GIT_CONFIG_NOSYSTEM: "1", HOME: root,
        PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "", CONTENT_LENGTH: String(body.length), REMOTE_USER: "x-access-token", REMOTE_ADDR: "127.0.0.1",
      },
    });
    child.stdin.end(body);
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.on("close", () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf("\r\n\r\n") >= 0 ? out.indexOf("\r\n\r\n") + 4 : out.indexOf("\n\n") + 2;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of out.subarray(0, split).toString("utf8").split(/\r?\n/).filter(Boolean)) {
        const at = line.indexOf(":");
        const name = line.slice(0, at).toLowerCase(), value = line.slice(at + 1).trim();
        if (name === "status") status = parseInt(value, 10); else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.end(out.subarray(split));
      resolve();
    });
  });
}

/** A bare repository for acme/web with one commit on main, served by the stand-in. */
function makeRepository(root: string): void {
  const bare = join(root, "acme", "web.git");
  mkdirSync(join(root, "acme"), { recursive: true });
  const env = identity();
  spawnSync("git", ["init", "-q", "--bare", bare], { env });
  spawnSync("git", ["-C", bare, "config", "http.receivepack", "true"], { env });
  spawnSync("git", ["-C", bare, "symbolic-ref", "HEAD", "refs/heads/main"], { env });
  const work = mkdtempSync(join(tmpdir(), "agb-work-"));
  spawnSync("git", ["init", "-q", "-b", "main", work], { env });
  writeFileSync(join(work, "README"), "hello\n");
  spawnSync("git", ["-C", work, "add", "README"], { env });
  spawnSync("git", ["-C", work, "commit", "-q", "-m", "init"], { env });
  spawnSync("git", ["-C", work, "push", "-q", bare, "HEAD:refs/heads/main"], { env });
}

const identity = () => ({ PATH: process.env.PATH!, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });

const freePort = async () => {
  const probe = http.createServer();
  const url = await listen(probe);
  probe.close();
  return Number(new URL(url).port);
};

/** One user, one machine, a gateway over them, and the stand-in. Two sessions: one read-only, one that can write. */
async function world(t: TestContext) {
  const db = tempDb();
  t.after(db.close);
  const home = mkdtempSync(join(tmpdir(), "agb-home-"));
  writeFileSync(join(home, ".gitconfig"), "[credential]\n\thelper = store\n"); // a store helper the image might carry: it must not run
  const root = mkdtempSync(join(tmpdir(), "agb-root-"));
  makeRepository(root);
  const standin = await standIn(root);
  t.after(standin.close);
  const gwPort = await freePort();
  const gateway = `http://127.0.0.1:${gwPort}`;
  const cfg = {
    AGENTBASE_SECRET_KEY: SECRET, AGENTBASE_GITHUB_URL: gateway, AGENTBASE_GITHUB_UPSTREAM: "https://github.com",
    AGENTBASE_GITHUB_API_UPSTREAM: standin.apiUrl, AGENTBASE_GITHUB_APP_ID: "42", AGENTBASE_GITHUB_APP_KEY: privateKey,
    AGENTBASE_GITHUB_APP_SLUG: "agentbase", AGENTBASE_GITHUB_BOT_ID: 7,
  };
  const server = createGateway(db, cfg, [githubDefinition]);
  await new Promise<void>((done) => server.listen(gwPort, "127.0.0.1", done));
  let gatewayUp = true;
  const stopGateway = () => { if (gatewayUp) { gatewayUp = false; server.close(); server.closeAllConnections(); } };
  t.after(stopGateway);

  const user = db.user;
  const machine = createMachine(db, user, "dev", SANDBOX).machine.id;
  const read = await saveToolConnection(db, user, { connector: "github", account: "acme", details: installation(), access: "read" });
  const write = await saveToolConnection(db, user, { connector: "github", account: "acme", details: installation(), access: "write" });
  const readSession = randomUUID(), writeSession = randomUUID();
  const bound = (access: "read" | "write") => ({ repositories: [{ id: 1, full_name: "acme/web" }], access });
  const readPlaceholder = mintPlaceholder(db, user, machine, "github", read, bound("read"), readSession);
  const writePlaceholder = mintPlaceholder(db, user, machine, "github", write, bound("write"), writeSession);

  // The helpers, written as the launch writes them, with the stand-in's host in place of github.com.
  const helperDir = mkdtempSync(join(tmpdir(), "agb-bin-"));
  const helper = join(helperDir, "git-credential-agentbase");
  writeFileSync(helper, GIT_HELPER_SOURCE);
  chmodSync(helper, 0o755);
  const hooks = githubHooks(cfg);
  const sandboxEnv = (placeholder: string, session: string, access: "read" | "write") => {
    const env = hooks.sandbox!({ address: gateway, placeholder, connection: {} as never, scope: bound(access), session }) as Record<string, string>;
    const host = `127.0.0.1:${Number(new URL(standin.gitUrl).port)}`;
    // The same settings the launch gives, plus the stand-in's host: its helper is found by git's URL section, the same way.
    return {
      ...env, PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1", AGENTBASE_GIT_HOST: host,
      GIT_CONFIG_VALUE_1: helper, GIT_CONFIG_COUNT: "5",
      GIT_CONFIG_KEY_3: `credential.http://${host}.helper`, GIT_CONFIG_VALUE_3: helper,
      GIT_CONFIG_KEY_4: `credential.http://${host}.useHttpPath`, GIT_CONFIG_VALUE_4: "true",
    };
  };
  const gitUrl = `${standin.gitUrl}/acme/web.git`;
  return {
    db, user, home, root, standin, gateway, server, stopGateway, readSession, writeSession, readPlaceholder, writePlaceholder,
    readEnv: sandboxEnv(readPlaceholder, readSession, "read"), writeEnv: sandboxEnv(writePlaceholder, writeSession, "write"),
    gitUrl, helper, helperDir,
    host: `127.0.0.1:${gwPort}`,
  };
}

const installation = () => ({ installation_id: 123, repositories: [{ id: 1, full_name: "acme/web" }] });

// Async on purpose: the gateway runs in this process, so a blocking spawn would stop it from answering the helper.
const run = (cmd: string, args: string[], env: Record<string, string>, cwd?: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const child = spawn(cmd, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d: Buffer) => { out += d; });
  child.stderr.on("data", (d: Buffer) => { err += d; });
  child.on("close", (code) => resolve({ code, out, err }));
});

const git = (args: string[], env: Record<string, string>, cwd?: string) => run("git", args, env, cwd);

const tokenRequest = (w: Awaited<ReturnType<typeof world>>, placeholder: string, body: unknown) =>
  request(w.gateway, w.host, "POST", TOKEN_PATH, { authorization: `Bearer ${placeholder}`, "content-type": "application/json" }, JSON.stringify(body));

// --- the token endpoint, as the gateway answers it ---

test("a session's token is narrowed to its repository, and GitHub is asked for exactly that set at the session's access (D6)", async (t) => {
  const w = await world(t);
  const res = await tokenRequest(w, w.readPlaceholder, { session: w.readSession, repositories: ["acme/web"] });
  assert.equal(res.status, 200);
  const answer = JSON.parse(res.text) as { token: string; expires_at: string; permissions: Record<string, string>; repositories: string[] };
  assert.deepEqual(w.standin.mintRequests[0], { repositories: ["web"], permissions: { contents: "read", pull_requests: "read", issues: "read" } });
  assert.deepEqual(answer.repositories, ["acme/web"], "the repositories GitHub granted");
  assert.deepEqual(answer.permissions, { contents: "read", pull_requests: "read", issues: "read" }, "the permissions GitHub granted");
  assert.ok(Date.parse(answer.expires_at) > Date.now(), "the token says when it expires");
});

test("a repository the session is not bound to is refused by the gateway, and GitHub is never asked (D6)", async (t) => {
  const w = await world(t);
  const res = await tokenRequest(w, w.readPlaceholder, { session: w.readSession, repositories: ["acme/api"] });
  assert.equal(res.status, 403);
  assert.match(JSON.parse(res.text).message, /not a repository of this session/);
  assert.equal(w.standin.mintRequests.length, 0);
});

test("a request names the placeholder's own session, or it is refused (D6)", async (t) => {
  const w = await world(t);
  assert.equal((await tokenRequest(w, w.readPlaceholder, { session: randomUUID() })).status, 401);
  assert.equal((await request(w.gateway, w.host, "POST", TOKEN_PATH, { "content-type": "application/json" }, JSON.stringify({ session: w.readSession }))).status, 401, "no placeholder, no token");
  assert.equal(w.standin.mintRequests.length, 0);
});

test("the token path takes POST only, and nothing else on the gateway is proxied for GitHub (D2)", async (t) => {
  const w = await world(t);
  assert.equal((await request(w.gateway, w.host, "GET", TOKEN_PATH, { authorization: `Bearer ${w.readPlaceholder}` })).status, 405);
  assert.equal((await request(w.gateway, w.host, "GET", "/acme/web.git/info/refs?service=git-upload-pack", { authorization: `Bearer ${w.readPlaceholder}` })).status, 404);
});

test("minute 89: a token minted for a session that runs 89 minutes is a fresh one, not the expired one (D6, no renewal loop)", async (t) => {
  const w = await world(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const first = JSON.parse((await tokenRequest(w, w.writePlaceholder, { session: w.writeSession })).text).token as string;
  t.mock.timers.setTime(start + 89 * 60_000);
  const later = await tokenRequest(w, w.writePlaceholder, { session: w.writeSession });
  assert.equal(later.status, 200);
  const second = JSON.parse(later.text).token as string;
  assert.notEqual(second, first, "the first token expired at minute 60; a new one was minted");
  assert.equal(w.standin.minted.length, 2);
});

test("ending a session revokes the tokens it was given and deletes its placeholders, so nothing more can be asked for (docs/tokens-on-demand.md)", async (t) => {
  const w = await world(t);
  const token = JSON.parse((await tokenRequest(w, w.writePlaceholder, { session: w.writeSession })).text).token as string;
  await endSession(w.db, w.writeSession);
  assert.equal(w.standin.minted.find((m) => m.token === token)!.revoked, true, "GitHub revoked the token");
  assert.equal((await tokenRequest(w, w.writePlaceholder, { session: w.writeSession })).status, 401, "the placeholder is gone");
});

// --- real git against the stand-in, through the helper ---

test("real git: a clone gets its token from the helper, and git writes no credential to disk (D7, L5)", async (t) => {
  const w = await world(t);
  const dest = join(w.root, "clone");
  const cloned = await git(["clone", "-q", w.gitUrl, dest], w.readEnv);
  assert.equal(cloned.code, 0, cloned.err);
  assert.equal(readFileSync(join(dest, "README"), "utf8"), "hello\n");
  assert.deepEqual(w.standin.mintRequests.at(-1)!.repositories, ["web"], "the token was for this one repository");
  assert.equal(existsSync(join(w.home, ".git-credentials")), false, "store never runs, so ~/.git-credentials is never written");
});

test("real git: a read session cannot push; a write session pushes an agent branch, and GitHub's ruleset (here, the stand-in's) refuses main (user rules)", async (t) => {
  const w = await world(t);
  const dest = join(w.root, "work");
  assert.equal((await git(["clone", "-q", w.gitUrl, dest], w.readEnv)).code, 0);
  await git(["-C", dest, "checkout", "-q", "-b", "agentbase/x"], identity());
  writeFileSync(join(dest, "README"), "changed\n");
  await git(["-C", dest, "commit", "-q", "-am", "change"], identity());
  const denied = await git(["-C", dest, "push", "-q", "origin", "agentbase/x"], w.readEnv);
  assert.notEqual(denied.code, 0, "a read token cannot push");
  const ok = await git(["-C", dest, "push", "-q", "origin", "agentbase/x"], w.writeEnv);
  assert.equal(ok.code, 0, ok.err);
  const onMain = await git(["-C", dest, "push", "-q", "origin", "HEAD:main"], w.writeEnv);
  assert.notEqual(onMain.code, 0, "main is refused on the wire");
  assert.match(onMain.err, /main is protected|refused|403/);
});

test("real git, minute 89: a push a session makes at minute 89 succeeds with a token minted then, not the one from minute 0 (D6)", async (t) => {
  const w = await world(t);
  const dest = join(w.root, "long");
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  assert.equal((await git(["clone", "-q", w.gitUrl, dest], w.writeEnv)).code, 0);
  await git(["-C", dest, "checkout", "-q", "-b", "agentbase/long"], identity());
  writeFileSync(join(dest, "a"), "1\n");
  await git(["-C", dest, "add", "a"], identity());
  await git(["-C", dest, "commit", "-q", "-m", "one"], identity());
  assert.equal((await git(["-C", dest, "push", "-q", "origin", "agentbase/long"], w.writeEnv)).code, 0);
  t.mock.timers.setTime(start + 89 * 60_000);
  writeFileSync(join(dest, "a"), "2\n");
  await git(["-C", dest, "commit", "-q", "-am", "two"], identity());
  const late = await git(["-C", dest, "push", "-q", "origin", "agentbase/long"], w.writeEnv);
  assert.equal(late.code, 0, late.err);
  assert.equal(w.standin.minted.length, 3, "clone, first push, and the push at minute 89 each minted a token");
});

test("real git: with the gateway stopped, git fails closed; it does not fall back to anonymous access (D7, fail-closed)", async (t) => {
  const w = await world(t);
  w.stopGateway();
  const dest = join(w.root, "closed");
  const result = await git(["clone", "-q", w.gitUrl, dest], w.readEnv);
  assert.notEqual(result.code, 0);
  assert.match(result.err, /could not be reached|terminal prompts disabled|Authentication failed|could not read Username/);
  assert.equal(existsSync(dest), false);
});

test("real git: after a session ends, its helper gets no token and git fails", async (t) => {
  const w = await world(t);
  assert.equal((await git(["clone", "-q", w.gitUrl, join(w.root, "before")], w.readEnv)).code, 0);
  await endSession(w.db, w.readSession);
  const after = await git(["clone", "-q", w.gitUrl, join(w.root, "after")], w.readEnv);
  assert.notEqual(after.code, 0);
});

test("after git operations the box holds no GitHub token: no token in its environment, and no credential file under its home (D7, L1)", async (t) => {
  const w = await world(t);
  assert.equal((await git(["clone", "-q", w.gitUrl, join(w.root, "held")], w.writeEnv)).code, 0);
  const values = Object.values(w.writeEnv);
  assert.ok(values.every((v) => !v.includes("ghs_")), "no GitHub token in the environment");
  assert.equal((w.writeEnv as Record<string, string>).AGENTBASE_GITHUB_PLACEHOLDER?.startsWith("agb_"), true, "the only credential is the session's placeholder, which the gateway checks");
  assert.equal(existsSync(join(w.home, ".git-credentials")), false);
  const everything = readdirSync(w.home).map((name) => readFileSync(join(w.home, name), "utf8")).join("\n");
  assert.equal(everything.includes("ghs_"), false, "no token was written to the home directory");
});

test("the helper's store and erase do nothing, so a credential git hands them is never kept (D7)", async (t) => {
  const w = await world(t);
  const input = "protocol=https\nhost=github.com\npath=acme/web.git\nusername=x-access-token\npassword=ghs_secret\n";
  for (const op of ["store", "erase"]) {
    const run = spawnSync("node", [w.helper, op], { input, env: w.writeEnv, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  }
  assert.equal(existsSync(join(w.home, ".git-credentials")), false);
});

test("a token minted for repository A is refused on repository B, by the stand-in (the stand-in plays GitHub's scope rule)", async (t) => {
  const w = await world(t);
  const minted = JSON.parse((await tokenRequest(w, w.readPlaceholder, { session: w.readSession, repositories: ["acme/web"] })).text).token as string;
  const basic = `Basic ${Buffer.from(`x-access-token:${minted}`).toString("base64")}`;
  const otherRepo = await fetchStandIn(w.standin.gitUrl, "/acme/api.git/info/refs?service=git-upload-pack", basic);
  assert.equal(otherRepo.status, 403);
  const ownRepo = await fetchStandIn(w.standin.gitUrl, "/acme/web.git/info/refs?service=git-upload-pack", basic);
  assert.equal(ownRepo.status, 200);
});

const fetchStandIn = (base: string, path: string, authorization: string) =>
  new Promise<{ status: number }>((resolve, reject) => {
    const req = http.get(`${base}${path}`, { headers: { authorization } }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode ?? 0 })); });
    req.on("error", reject);
  });

test("gh gets its token for one run, in GH_TOKEN only, and nothing is kept (D7, third bullet)", async (t) => {
  const w = await world(t);
  // The wrapper lives in the helper directory, as the launch writes it, and skips that directory when it looks for the real gh.
  const bin = w.helperDir;
  writeFileSync(join(bin, "gh"), GH_WRAPPER_SOURCE.replaceAll(HELPER_DIR, bin));
  chmodSync(join(bin, "gh"), 0o755);
  // A stand-in for the real gh: it prints the token it was given, so the test can see GH_TOKEN for its run only.
  const real = mkdtempSync(join(tmpdir(), "agb-real-"));
  writeFileSync(join(real, "gh"), "#!/bin/sh\necho \"$GH_TOKEN\"\n");
  chmodSync(join(real, "gh"), 0o755);
  const gh = await run(join(bin, "gh"), ["api", "x"], { ...w.writeEnv, PATH: `${bin}:${real}:${process.env.PATH}` });
  assert.equal(gh.code, 0, gh.err);
  assert.match(gh.out.trim(), /^ghs_/);
  assert.equal((w.writeEnv as Record<string, string | undefined>).GH_TOKEN, undefined, "the caller's environment never gets it");
});
