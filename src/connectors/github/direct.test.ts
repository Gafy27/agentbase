// The direct GitHub path (docs/tokens-on-demand.md): a personal token is the connection, the launch writes it into the sandbox's token file,
// and git and gh read that file. The stand-in is local: it checks the token on each request, as GitHub would, but it is not GitHub. Each
// claim it supports is proved here; the claims that need the real service are listed in the doc rather than asserted here.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { listen } from "../../gateway/test-http.ts";
import githubDefinition from "./definition.ts";
import { githubHooks } from "./hooks.ts";
import { githubGitProvider } from "../git/github.ts";
import { assembleGitSandbox, CACHE_DIR, GIT_HELPER, GIT_HELPER_SOURCE, GIT_SYSTEM_CONFIG, HELPER_DIR } from "../git/sandbox.ts";

const CACHE_FILE = CACHE_DIR + "/github.json";
const GH_WRAPPER = githubGitProvider.cli!.binary;
const GH_WRAPPER_SOURCE = githubGitProvider.cli!.wrapperSource(GIT_HELPER);
const GIT_SYSTEM_CONFIG_SOURCE = assembleGitSandbox([{ provider: githubGitProvider, token: "unused" }]).systemFiles.find((f) => f.path === GIT_SYSTEM_CONFIG)!.content;

/** Two personal tokens the stand-in knows: one may read and write contents, the other only read. Anything else is refused. */
const WRITE_TOKEN = "github_pat_write_0123456789abcdefghij";
const READ_TOKEN = "github_pat_read_0123456789abcdefghij";
const GRANTS: Record<string, string> = { [WRITE_TOKEN]: "write", [READ_TOKEN]: "read" };

/** A stand-in for GitHub's git smart HTTP service. It checks the token on every request and refuses what GitHub would refuse. */
async function standIn(root: string) {
  const requests: { authorization: string | undefined; path: string; status: number }[] = [];
  const git = http.createServer(async (req, res) => {
    let body = await readAll(req);
    if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
    const url = new URL(req.url ?? "/", "http://git");
    const match = /^\/(acme\/[^/]+)\.git\//.exec(url.pathname);
    const reject = (status: number, message: string) => {
      requests.push({ authorization: req.headers.authorization, path: url.pathname, status });
      if (status === 401) res.writeHead(401, { "www-authenticate": 'Basic realm="stand-in"' }).end();
      else reply(res, status, { message });
    };
    if (!match) return reject(404, "not found");
    const token = basicPassword(req.headers.authorization);
    const grant = token === undefined ? undefined : GRANTS[token];
    if (grant === undefined) return reject(401, "bad credentials");
    const writes = url.pathname.endsWith("git-receive-pack") || url.searchParams.get("service") === "git-receive-pack";
    if (writes && grant !== "write") return reject(403, "the token cannot write contents");
    // The branch rule is GitHub's ruleset in production. The stand-in only mimics it so that a push to main is refused on the wire.
    if (writes && body.toString("latin1").includes(" refs/heads/main")) return reject(403, "refused: main is protected");
    requests.push({ authorization: req.headers.authorization, path: url.pathname, status: 200 });
    await cgi(root, req, url, body, res);
  });
  const gitUrl = await listen(git);
  const close = () => { git.close(); git.closeAllConnections(); };
  return { gitUrl, requests, close };
}

/** The password of a basic credential (git sends the token there) or of a bearer header. */
function basicPassword(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  if (authorization.startsWith("Bearer ")) return authorization.slice("Bearer ".length);
  if (!authorization.startsWith("Basic ")) return undefined;
  return Buffer.from(authorization.slice("Basic ".length), "base64").toString("utf8").split(":").slice(1).join(":");
}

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

const identity = () => ({ PATH: process.env.PATH!, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });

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

/** Async on purpose: the stand-in runs in this process, so a blocking spawn would stop it from answering git. */
const run = (cmd: string, args: string[], env: Record<string, string>, input = "") => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d: Buffer) => { out += d; });
  child.stderr.on("data", (d: Buffer) => { err += d; });
  child.on("close", (code) => resolve({ code, out, err }));
  child.stdin.on("error", () => {}); // a command that exits before reading its input closes the pipe; that is not a failure
  child.stdin.end(input);
});
const git = (args: string[], env: Record<string, string>) => run("git", args, env);

/** The machine's helpers as the launch writes them, a cache entry that also names the stand-in's host, and git's settings for that host. */
async function world(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "agb-home-"));
  writeFileSync(join(home, ".gitconfig"), "[credential]\n\thelper = store\n"); // a store helper the image might carry: it must not run
  const root = mkdtempSync(join(tmpdir(), "agb-root-"));
  makeRepository(root);
  const standin = await standIn(root);
  t.after(standin.close);
  const helperDir = mkdtempSync(join(tmpdir(), "agb-bin-"));
  const helper = join(helperDir, "git-credential-agentbase");
  writeFileSync(helper, GIT_HELPER_SOURCE);
  chmodSync(helper, 0o755);
  // No test may reach a real gh: a stand-in gh that refuses goes first on PATH.
  const noGh = mkdtempSync(join(tmpdir(), "agb-nogh-"));
  writeFileSync(join(noGh, "gh"), "#!/bin/sh\necho 'gh is not used in this test' >&2\nexit 127\n");
  chmodSync(join(noGh, "gh"), 0o755);
  const PATH = [noGh, ...(process.env.PATH ?? "").split(":").filter((d) => d !== HELPER_DIR)].join(":");
  const host = `127.0.0.1:${Number(new URL(standin.gitUrl).port)}`;
  const gitUrl = `${standin.gitUrl}/acme/web.git`;
  const cacheDir = join(home, "cache");
  // The environment git gets in the sandbox: the hook's settings, with the helper pointed at the stand-in's host and this test's token file.
  const gitEnv = (cacheDirPath: string): Record<string, string> => ({
    ...(githubHooks().sandbox!({ address: "", placeholder: "", connection: {} as never, scope: null, session: "" }) as Record<string, string>),
    PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", AGENTBASE_GIT_CACHE_DIR: cacheDirPath,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: `credential.http://${host}.helper`, GIT_CONFIG_VALUE_1: helper,
    GIT_CONFIG_KEY_2: `credential.http://${host}.useHttpPath`, GIT_CONFIG_VALUE_2: "true",
  });
  return { home, standin, helper, helperDir, PATH, host, gitUrl, gitEnv, cacheDir };
}

type World = Awaited<ReturnType<typeof world>>;

/** Writes the GitHub cache entry the launch writes for a token. Returns the cache dir gitEnv should use. */
function placeToken(w: World, token: string, subdir = "default"): string {
  const files = githubHooks().sandboxFiles!({ address: "", placeholder: "", connection: {} as never, scope: null, session: "", key: token }).files;
  const file = files.find((f) => f.path === CACHE_FILE)!;
  const dir = join(w.cacheDir, subdir);
  mkdirSync(dir, { recursive: true });
  // The stand-in answers on a loopback host, so the entry lists it beside github.com.
  const entry = JSON.parse(file.content) as { hosts: string[] };
  writeFileSync(join(dir, "github.json"), JSON.stringify({ ...entry, hosts: [...entry.hosts, w.host] }), { mode: 0o600 });
  return dir;
}

// --- the definition and what the launch writes ---

test("GitHub is a personal token connection, like Bitbucket: a direct credential with no gateway route, address or sign-in (docs/tokens-on-demand.md)", () => {
  assert.equal(githubDefinition.connect, "secret");
  assert.equal(githubDefinition.credential, "direct");
  assert.equal(githubDefinition.host, undefined, "a direct connector has no gateway address");
  assert.deepEqual(githubDefinition.routes, [], "git and gh talk to GitHub directly, so no path is proxied");
  assert.deepEqual(githubDefinition.env, {}, "the connector reads no App settings");
});

test("the token is in the sandbox's token file alone, owner-only; the environment carries git's settings and no token", () => {
  const files = githubHooks().sandboxFiles!({ address: "", placeholder: "", connection: {} as never, scope: null, session: "", key: WRITE_TOKEN }).files;
  const file = files.find((f) => f.path === CACHE_FILE)!;
  assert.equal(file.mode, "600", "the token file is written owner-only");
  assert.deepEqual(JSON.parse(file.content), { id: "github", hosts: ["github.com"], username: "x-access-token", token: WRITE_TOKEN });
  const env = githubHooks().sandbox!({ address: "", placeholder: "", connection: {} as never, scope: null, session: "" }) as Record<string, string>;
  assert.ok(!Object.values(env).some((v) => v.includes(WRITE_TOKEN)), "the token is not in the environment");
  assert.equal(files.filter((f) => f.content.includes(WRITE_TOKEN)).length, 1, "the token is in the token file alone");
});

test("a connection with no key is refused by the hook: the launch never writes a sandbox without its token", () => {
  assert.throws(() => githubHooks().sandboxFiles!({ address: "", placeholder: "", connection: {} as never, scope: null, session: "" }), /token was not opened/);
});

// --- real git, through the helper, against the stand-in ---

test("real git: a clone and a feature-branch push use the connection's token, with no gateway in the path", async (t) => {
  const w = await world(t);
  const token = placeToken(w, WRITE_TOKEN);
  const work = mkdtempSync(join(tmpdir(), "agb-clone-"));
  const clone = await git(["clone", "-q", w.gitUrl, join(work, "web")], w.gitEnv(token));
  assert.equal(clone.code, 0, clone.err);
  const push = await git(["-C", join(work, "web"), "push", "-q", "origin", "HEAD:refs/heads/agentbase/feature"], w.gitEnv(token));
  assert.equal(push.code, 0, push.err);
});

test("real git: a read token can clone but not push; a push to main is refused by the stand-in's ruleset from a write token (user rules)", async (t) => {
  const w = await world(t);
  const readToken = placeToken(w, READ_TOKEN, "read.json");
  const work = mkdtempSync(join(tmpdir(), "agb-read-"));
  assert.equal((await git(["clone", "-q", w.gitUrl, join(work, "web")], w.gitEnv(readToken))).code, 0, "a read token can clone");
  const refused = await git(["-C", join(work, "web"), "push", "-q", "origin", "HEAD:refs/heads/agentbase/x"], w.gitEnv(readToken));
  assert.notEqual(refused.code, 0, "a read token cannot push");
  // A new commit, so the push to main carries an update the stand-in can refuse (pushing the same commit sends nothing).
  writeFileSync(join(work, "web", "CHANGE"), "x\n");
  spawnSync("git", ["-C", join(work, "web"), "add", "CHANGE"], { env: identity() });
  spawnSync("git", ["-C", join(work, "web"), "commit", "-q", "-m", "change"], { env: identity() });
  const writeToken = placeToken(w, WRITE_TOKEN, "write.json");
  const main = await git(["-C", join(work, "web"), "push", "-q", "origin", "HEAD:refs/heads/main"], w.gitEnv(writeToken));
  assert.notEqual(main.code, 0, "the stand-in refuses main on the wire");
});

test("a token GitHub does not know is refused on the wire, and git fails rather than going anonymous (fail-closed)", async (t) => {
  const w = await world(t);
  const bogus = placeToken(w, "github_pat_nope_0123456789abcdefghijklmnop", "bogus.json");
  const work = mkdtempSync(join(tmpdir(), "agb-bogus-"));
  const clone = await git(["clone", "-q", w.gitUrl, join(work, "web")], w.gitEnv(bogus));
  assert.notEqual(clone.code, 0, "an unknown token does not clone");
  assert.ok(w.standin.requests.some((r) => r.status === 401), "the stand-in refused it");
});

// --- the helpers read the token file and nothing else ---

test("the helper answers git for github.com with the token, and prints nothing for another host", async (t) => {
  const w = await world(t);
  const token = placeToken(w, WRITE_TOKEN);
  const env = w.gitEnv(token);
  const answered = await run(w.helper, ["get"], env, "protocol=https\nhost=github.com\npath=acme/web.git\n\n");
  assert.equal(answered.code, 0, answered.err);
  assert.equal(answered.out, `username=x-access-token\npassword=${WRITE_TOKEN}\n`);
  const other = await run(w.helper, ["get"], env, "protocol=https\nhost=example.com\npath=acme/web.git\n\n");
  assert.equal(other.code, 0);
  assert.equal(other.out, "", "another host gets no credential");
});

test("the helper fails when the token file is missing, and store and erase keep nothing", async (t) => {
  const w = await world(t);
  const missing = await run(w.helper, ["token", "github"], w.gitEnv(join(w.cacheDir, "absent")));
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /no github token is set/);
  const cacheDir = placeToken(w, WRITE_TOKEN, "store");
  const before = readFileSync(join(cacheDir, "github.json"), "utf8");
  assert.equal((await run(w.helper, ["store"], w.gitEnv(cacheDir))).code, 0);
  assert.equal((await run(w.helper, ["erase"], w.gitEnv(cacheDir))).code, 0);
  assert.equal(readFileSync(join(cacheDir, "github.json"), "utf8"), before, "store and erase leave the token file as it was");
});

test("gh gets the token for its own run only: the wrapper sets GH_TOKEN for the real gh, and nothing else holds it", async (t) => {
  const w = await world(t);
  const cacheDir = placeToken(w, WRITE_TOKEN, "gh");
  // The wrapper with its directory swapped for this test's, and a real gh stand-in that reports the token it was given.
  const wrapDir = mkdtempSync(join(tmpdir(), "agb-wrap-"));
  const realDir = mkdtempSync(join(tmpdir(), "agb-real-"));
  writeFileSync(join(wrapDir, "gh"), GH_WRAPPER_SOURCE.replaceAll(HELPER_DIR, wrapDir), { mode: 0o755 });
  writeFileSync(join(wrapDir, "git-credential-agentbase"), GIT_HELPER_SOURCE, { mode: 0o755 });
  writeFileSync(join(realDir, "gh"), "#!/bin/sh\necho \"$GH_TOKEN\"\n", { mode: 0o755 });
  const env = { ...w.gitEnv(cacheDir), PATH: `${wrapDir}:${realDir}:${process.env.PATH}` };
  const ran = await run(join(wrapDir, "gh"), ["api", "user"], env);
  assert.equal(ran.code, 0, ran.err);
  assert.equal(ran.out.trim(), WRITE_TOKEN);
  const none = await run(join(wrapDir, "gh"), ["api", "user"], { ...env, AGENTBASE_GIT_CACHE_DIR: join(w.cacheDir, "absent") });
  assert.notEqual(none.code, 0, "gh does not run without a token");
});

test("the system files put git's helper and gh's wrapper where every shell finds them, with no token in them (docs/tokens-on-demand.md)", () => {
  const system = githubHooks().systemFiles!({ address: "", placeholder: "", connection: {} as never, scope: null, session: "", key: WRITE_TOKEN });
  const config = system.find((f) => f.path === GIT_SYSTEM_CONFIG)!;
  const wrapper = system.find((f) => f.path === GH_WRAPPER)!;
  assert.equal(config.mode, "644");
  assert.equal(wrapper.mode, "755");
  assert.equal(GH_WRAPPER, "/usr/local/bin/gh", "gh's wrapper sits on the PATH of login and non-login shells alike");
  assert.ok(!system.some((f) => f.content.includes(WRITE_TOKEN)), "no system file carries the token");
});

test("git finds its helper from the system config alone, with no sandbox environment: a plain shell has it too", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agb-sys-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "gitconfig");
  writeFileSync(config, GIT_SYSTEM_CONFIG_SOURCE);
  const got = spawnSync("git", ["config", "-f", config, "--get-all", "credential.https://github.com.helper"], { encoding: "utf8" });
  assert.equal(got.status, 0, got.stderr);
  assert.deepEqual(got.stdout.split("\n").slice(0, -1), ["", GIT_HELPER], "the reset first, then the helper by absolute path");
  const pathed = spawnSync("git", ["config", "-f", config, "--get", "credential.https://github.com.useHttpPath"], { encoding: "utf8" });
  assert.equal(pathed.stdout.trim(), "true");
});

test("the token file is owner-only once placed", async (t) => {
  const w = await world(t);
  const cacheDir = placeToken(w, WRITE_TOKEN, "mode");
  assert.equal(statSync(join(cacheDir, "github.json")).mode & 0o777, 0o600);
});
