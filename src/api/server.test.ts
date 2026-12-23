import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { Config } from "../config.ts";
import { tempDb } from "../test-db.ts";
import { createServer } from "./server.ts";
import { DeviceHub, hashToken } from "./device.ts";
import { DeviceSignIns } from "../connectors/github/sign-in.ts";

const TOKEN = randomBytes(32).toString("base64url");
const probe = async (_provider: string, key: string) => { if (key !== "e2b-good-key") throw new Error(`unknown key ${key}`); };
const CREDENTIALS = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-subscription-token", refreshToken: "sk-ant-ort01-refresh", expiresAt: Date.now() + 3_600_000 } });

/** A server over `db`, listening on a free port. Closed when the test ends; the database is the caller's. Returns a client for its calls. */
function serve(t: { after: (fn: () => void) => void }, db: ReturnType<typeof tempDb>, config: Config, hub = new DeviceHub()) {
  const server = createServer(db, { config, secret: Buffer.alloc(32, 1), probe, hub }).listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, token = TOKEN) => {
    const res = await fetch(base + path, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, body: text ? JSON.parse(text) as any : undefined };
  };
  return { call, hub };
}

/** One server over a temporary SQLite file, closed when the test ends. `db` and `hub` are the server's own. */
async function setupWith(t: { after: (fn: () => void) => void }, timeouts: Record<string, number> = {}, composio: Record<string, unknown> = {}) {
  const db = tempDb();
  t.after(() => db.close());
  const config = Config.parse({ dataDir: db.dir, token: TOKEN, sealKey: randomBytes(32).toString("base64"), timeouts, composio });
  return { ...serve(t, db, config), db, config };
}

async function setup(t: { after: (fn: () => void) => void }) {
  return (await setupWith(t)).call;
}

test("every call needs the config's token", async (t) => {
  const call = await setup(t);
  assert.equal((await call("GET", "/machines", undefined, "")).status, 401);
  assert.equal((await call("GET", "/machines", undefined, "wrong")).status, 401);
  assert.equal((await call("GET", "/nothing-here")).status, 404);
});

test("a machine is created, listed and deleted by name", async (t) => {
  const call = await setup(t);
  const made = await call("POST", "/machines", { name: "dev", provider: "e2b" });
  assert.equal(made.status, 201);
  assert.equal(made.body.name, "dev");
  assert.deepEqual((await call("GET", "/machines")).body.map((m: { name: string }) => m.name), ["dev"]);
  assert.equal((await call("POST", "/machines", { name: "Bad Name", provider: "e2b" })).status, 400);
  assert.equal((await call("DELETE", "/machines/dev")).status, 204);
  assert.deepEqual((await call("GET", "/machines")).body, []);
});

test("a provider key is checked, sealed and never returned; a refused key is not stored", async (t) => {
  const call = await setup(t);
  const refused = await call("POST", "/providers", { provider: "e2b", key: "bad-key" });
  assert.equal(refused.status, 422);
  assert.deepEqual((await call("GET", "/providers")).body, []);

  const saved = await call("POST", "/providers", { provider: "e2b", key: "e2b-good-key" });
  assert.equal(saved.status, 201);
  assert.ok(!saved.text.includes("e2b-good-key"));
  assert.ok(!(await call("GET", "/providers")).text.includes("e2b-good-key"));
  assert.equal((await call("DELETE", "/providers/e2b")).status, 204);
});

test("a key with parts is sent as its fields, joined by the service, probed whole, and refused without echoing a part", async (t) => {
  const call = await setup(t);
  const listed = (await call("GET", "/sandbox-providers")).body as { name: string; keyFields?: { name: string; secret: boolean }[] }[];
  assert.deepEqual(listed.find((p) => p.name === "vercel")?.keyFields?.map((f) => [f.name, f.secret]), [["teamId", false], ["projectId", false], ["token", true]]);
  assert.equal(listed.find((p) => p.name === "e2b")?.keyFields, undefined);
  const refused = await call("POST", "/providers", { provider: "vercel", fields: { teamId: "team_1", projectId: "prj_1", token: "vcp_secret" } });
  assert.equal(refused.status, 422);
  assert.ok(!refused.text.includes("vcp_secret"), refused.text);
  assert.equal((await call("POST", "/providers", { provider: "vercel", fields: { teamId: "team_1", projectId: " ", token: "vcp_secret" } })).status, 422);
  assert.equal((await call("POST", "/providers", { provider: "e2b", fields: { key: "e2b-good-key" } })).status, 422);
  assert.equal((await call("POST", "/providers", { provider: "e2b", key: "e2b-good-key", fields: {} })).status, 400);
  assert.deepEqual((await call("GET", "/providers")).body, []);
});

test("a subscription is stored only when it is a Claude Code login, and its token is never echoed", async (t) => {
  const call = await setup(t);
  assert.equal((await call("POST", "/subscriptions", { provider: "anthropic", credentials: "not a login" })).status, 400);
  const saved = await call("POST", "/subscriptions", { provider: "anthropic", credentials: CREDENTIALS });
  assert.equal(saved.status, 201);
  assert.ok(typeof saved.body.expires_at === "string");
  assert.ok(!saved.text.includes("sk-ant-oat01"));
  const listed = await call("GET", "/subscriptions");
  assert.deepEqual(listed.body.map((s: { provider: string }) => s.provider), ["anthropic"]);
  assert.ok(!listed.text.includes("sk-ant-oat01"));
  const sizes = await call("GET", "/sandbox-providers");
  assert.deepEqual(sizes.body.find((p: { name: string }) => p.name === "e2b").sizes, { pairs: [[2, 4], [4, 8]] });
});

test("a connection's key is sealed on arrival and never returned; the connectors that were gateway routes are not connectors any more", async (t) => {
  const call = await setup(t);
  const key = await call("POST", "/connections", { connector: "github", key: "tok-secret-value" });
  assert.equal(key.status, 201);
  assert.ok(!(await call("GET", "/connections")).text.includes("tok-secret-value"));
  assert.equal((await call("POST", "/connections", { connector: "firecrawl", key: "fc-key" })).status, 404, "firecrawl is a Composio tool now");
  assert.equal((await call("POST", "/connections", { connector: "mcp", key: "mcp-key" })).status, 404, "MCP servers are Composio tools now");
});

test("the ADE list is one list for every kind: a paired app names its scheme and where it lists machines, a terminal ADE is only its name", async (t) => {
  const { call } = await setupWith(t);
  const ades = (await call("GET", "/ades")).body as { name: string; kind: string; scheme?: string; removeFrom?: string; pasteInto?: string | null }[];
  assert.deepEqual(ades.map((a) => [a.name, a.kind]), [["t3", "pair"], ["orca", "pair"], ["herdr", "terminal"], ["amp", "terminal"]]);
  const [t3, orca] = [ades[0]!, ades[1]!];
  assert.equal(t3.scheme, "t3code");
  assert.equal(typeof t3.removeFrom, "string");
  assert.equal(t3.pasteInto, null, "T3 Code opens its own link");
  assert.equal(orca.scheme, "orca");
  assert.equal(orca.pasteInto, "Settings → Remote Orca Servers → Add Server", "Orca takes its link pasted");
  assert.equal(ades[2]!.scheme, undefined, "a terminal ADE has no pairing link");
});

test("GitHub is a token connection like Bitbucket; the connector list names the kinds", async (t) => {
  const call = await setup(t);
  const kinds = (await call("GET", "/connectors")).body.map((c: { name: string; connect: string }) => [c.name, c.connect]);
  assert.deepEqual(kinds, [["github", "secret"], ["gitlab", "secret"], ["bitbucket", "secret"]]);
});

test("GitHub signs in through a GitHub App: the routes start and poll the device flow, and the connection shows who signed in", async (t) => {
  const db = tempDb();
  const config = Config.parse({ dataDir: db.dir, token: TOKEN, sealKey: randomBytes(32).toString("base64"), github: { appClientId: "Iv23liTest" } });
  const answers: Record<string, unknown> = {
    "https://github.com/login/device/code": { device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 },
    "https://github.com/login/oauth/access_token": { access_token: "ghu_routes", expires_in: 28800, refresh_token: "ghr_routes" },
    "https://api.github.com/user": { login: "octocat" },
  };
  const sent: string[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    sent.push(`${url} ${init?.body ?? ""}`);
    return new Response(JSON.stringify(answers[url]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const server = createServer(db, { config, secret: Buffer.alloc(32, 1), probe, signIns: new DeviceSignIns({ fetch }) }).listen(0);
  t.after(() => {
    server.close();
    db.close();
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await globalThis.fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => undefined) as any };
  };
  const github = (await call("GET", "/connectors")).body.find((c: { name: string }) => c.name === "github");
  assert.deepEqual(github.sign_in, { kind: "github-app", app_client_id: "Iv23liTest", install_url: "https://github.com/apps/agentbase-cloud/installations/new" });
  assert.equal((await call("POST", "/connections/gitlab/sign-in", {})).status, 404, "only a connector with a sign-in has one");

  const started = await call("POST", "/connections/github/sign-in", {});
  assert.equal(started.status, 200);
  assert.equal(started.body.user_code, "ABCD-1234");
  assert.ok(sent[0]!.endsWith("client_id=Iv23liTest"), "the configured Client ID is used");
  const done = await call("POST", `/connections/sign-ins/${started.body.flow}`);
  assert.deepEqual({ ...done.body, id: undefined }, { state: "connected", connector: "github", login: "octocat", id: undefined });

  const [listed] = (await call("GET", "/connections")).body;
  assert.equal(listed.signed_in_as, "octocat");
  assert.equal(typeof listed.expires_at, "string");
  assert.equal(listed.details, undefined, "the stored details are not listed");
  assert.ok(!JSON.stringify(listed).includes("ghu_routes"));
  assert.equal((await call("POST", "/connections/sign-ins/not-a-flow")).status, 404);
});

test("a GitHub sign-in with no Client ID configured uses the agentbase App's default and its install page", async (t) => {
  const call = await setup(t);
  const github = (await call("GET", "/connectors")).body.find((c: { name: string }) => c.name === "github");
  assert.deepEqual(github.sign_in, { kind: "github-app", app_client_id: "Iv23liv6sHimEfVTA4Db", install_url: "https://github.com/apps/agentbase-cloud/installations/new" });
});

test("tools: a tool is its Composio slug; with no Composio key, enabling and connecting say so, and disabling still works", async (t) => {
  const { call } = await setupWith(t);
  assert.deepEqual((await call("GET", "/tools")).body, []);
  assert.equal((await call("POST", "/tools/gmail/enable")).status, 409, "enabling checks the slug with Composio, which this server has no key for");
  assert.equal((await call("POST", "/tools/gmail/connect")).status, 409);
  assert.equal((await call("POST", "/tools/Not_A_Slug/enable")).status, 400, "a slug that is not well formed is refused");
  assert.equal((await call("POST", "/tools/github/enable")).status, 409, "a git forge is not a tool");
  assert.equal((await call("DELETE", "/tools/gmail")).body.enabled, false);
});

test("a server with a Composio router enables a slug that Composio has, and refuses one it does not", async (t) => {
  const db = tempDb();
  t.after(db.close);
  const router = {
    async toolkitExists(slug: string) { return slug === "gmail"; },
    async create() { return { id: "s", mcp: null, connections: async () => ({}), connectLink: async (tool: string) => `https://connect.example/${tool}` }; },
    async resume() { throw new Error("unused"); },
  } as never;
  const config = Config.parse({ dataDir: db.dir, token: TOKEN, sealKey: randomBytes(32).toString("base64") });
  const server = createServer(db, { config, secret: Buffer.alloc(32, 1), probe, router: router as never }).listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}` } });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  assert.equal((await call("POST", "/tools/gmail/enable")).body.enabled, true);
  assert.equal((await call("POST", "/tools/notion/enable")).status, 404, "Composio has no toolkit named notion");
  assert.deepEqual((await call("GET", "/tools")).body, [{ tool: "gmail" }]);
  assert.deepEqual((await call("POST", "/tools/gmail/connect")).body, { url: "https://connect.example/gmail" });
});

test("the tool catalog is Composio's toolkits, and connected is the ones this person has connected; both need a Composio key", async (t) => {
  const db = tempDb();
  t.after(db.close);
  const router = {
    async toolkitExists() { return true; },
    async catalog() { return [{ slug: "gmail", name: "Gmail", logo: "https://logos.example/gmail.png", description: "Email" }]; },
    async connectedToolkits(userId: string) { return userId ? ["gmail"] : []; },
    async create() { throw new Error("unused"); },
    async resume() { throw new Error("unused"); },
  } as never;
  const config = Config.parse({ dataDir: db.dir, token: TOKEN, sealKey: randomBytes(32).toString("base64") });
  const server = createServer(db, { config, secret: Buffer.alloc(32, 1), probe, router: router as never }).listen(0);
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}` } });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  assert.deepEqual((await call("GET", "/tools/catalog")).body, [{ slug: "gmail", name: "Gmail", logo: "https://logos.example/gmail.png", description: "Email" }]);
  assert.deepEqual((await call("GET", "/tools/connected")).body, [{ tool: "gmail" }]);

  const bare = await setupWith(t);
  assert.equal((await bare.call("GET", "/tools/catalog")).status, 409, "no Composio key: the catalog says so");
  assert.equal((await bare.call("GET", "/tools/connected")).status, 409);
});

test("a session needs an InstaBox machine that is running; ending a session with no login changes nothing", async (t) => {
  const call = await setup(t);
  await call("POST", "/machines", { name: "dev", provider: "e2b" });
  assert.equal((await call("POST", "/agent-session", { name: "dev" })).status, 409);
  assert.equal((await call("POST", "/agent-session", { name: "missing" })).status, 404);
  assert.equal((await call("POST", "/agent-session/end", { name: "dev", session: "9b1e5a36-6f1d-4c1e-8a4f-2d7c1b0e5f10" })).status, 204);
});

test("a device machine's token is shown once, and only its hash is stored (docs/devices.md, step 2)", async (t) => {
  const { call, db } = await setupWith(t);
  const made = await call("POST", "/machines", { name: "fitlet", provider: "device" });
  assert.equal(made.status, 201);
  assert.equal(made.body.provider, "device");
  const token = made.body.token as string;
  assert.ok(token.length >= 40);

  const again = await call("POST", "/machines", { name: "fitlet", provider: "device" });
  assert.equal(again.status, 409);
  assert.equal(again.body.token, undefined);

  assert.doesNotMatch((await call("GET", "/machines")).text, new RegExp(token));
  const stored = db.query("SELECT * FROM machines WHERE name = 'fitlet'") as Record<string, unknown>[];
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(token));
  assert.equal(stored[0]!.device_token_hash, hashToken(token));
});

test("a device polls with its own token; a command runs on it and its result comes back (docs/devices.md, step 3)", async (t) => {
  const { call, hub } = await setupWith(t, { devicePollSeconds: 1 });
  const fitlet = (await call("POST", "/machines", { name: "fitlet", provider: "device" })).body;
  const other = (await call("POST", "/machines", { name: "other", provider: "device" })).body;

  assert.equal((await call("POST", "/device/poll", undefined, TOKEN)).status, 401);
  assert.equal((await call("POST", "/device/poll", undefined, "wrong")).status, 401);
  assert.equal((await call("POST", "/device/poll", undefined, fitlet.token)).status, 204);

  const answer = hub.run(fitlet.id, "echo hi", 5_000);
  const job = (await call("POST", "/device/poll", undefined, fitlet.token)).body;
  assert.deepEqual(job.command, "echo hi");

  // A result from another device does not answer this job.
  assert.equal((await call("POST", "/device/result", { id: job.id, exit: 0, stdout: "x" }, other.token)).status, 404);
  assert.equal((await call("POST", "/device/result", { id: job.id, exit: 0, stdout: "hi\n" }, fitlet.token)).status, 204);
  assert.deepEqual(await answer, { exit: 0, stdout: "hi\n" });
});

test("removing a device machine revokes its token (docs/devices.md, step 2)", async (t) => {
  const { call } = await setupWith(t, { devicePollSeconds: 1 });
  const fitlet = (await call("POST", "/machines", { name: "fitlet", provider: "device" })).body;
  assert.equal((await call("DELETE", "/machines/fitlet")).status, 204);
  assert.equal((await call("POST", "/device/poll", undefined, fitlet.token)).status, 401);
});

test("GET /git/repos: a repo list needs a connected forge that has one, and sends the sealed token to the forge, never back", async (t) => {
  const call = await setupWith(t).then((s) => s.call);
  // no connection yet: the forge is named, but nothing is connected
  const none = await call("GET", "/git/repos?provider=github");
  assert.equal(none.status, 409);
  assert.match(none.text, /connect github first/);
  // a forge with no list yet says so, and names the way round it
  assert.equal((await call("GET", "/git/repos?provider=gitlab")).status, 409);
  assert.match((await call("GET", "/git/repos?provider=gitlab")).text, /has no repository list yet/);
  // connected: the forge is asked with the token in its header, and the reply is the repos, without the token
  assert.equal((await call("POST", "/connections", { connector: "github", key: "ghp_secret_for_pick" })).status, 201);
  const real = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    // only the forge is stubbed; the test's own calls to the server go through
    if (!String(url).startsWith("https://api.github.com/")) return real(url, init);
    seen.push(`${String(url)} ${(init?.headers as Record<string, string>).authorization}`);
    return new Response(JSON.stringify([{ full_name: "you/app", clone_url: "https://github.com/you/app.git", default_branch: "main", private: true }]), { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const picked = await call("GET", "/git/repos?provider=github");
  assert.equal(picked.status, 200);
  assert.deepEqual(picked.body, [{ full_name: "you/app", clone_url: "https://github.com/you/app.git", default_branch: "main", private: true }]);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^https:\/\/api\.github\.com\/user\/repos\?per_page=100&sort=updated Bearer ghp_secret_for_pick$/);
  assert.ok(!picked.text.includes("ghp_secret_for_pick"));
});

test("API tokens: the config's token is one of them; a made token works until revoked, and its value is never shown again", async (t) => {
  const { call, db } = await setupWith(t);
  // the server stores the config token only as its hash
  const stored = db.query("SELECT name, token_hash FROM api_tokens") as { name: string; token_hash: string }[];
  assert.deepEqual(stored.map((row) => row.name), ["config"]);
  assert.equal(stored[0]!.token_hash, hashToken(TOKEN));
  assert.ok(!JSON.stringify(stored).includes(TOKEN), "the plain token is not in the database");

  const made = await call("POST", "/tokens", { name: "laptop" });
  assert.equal(made.status, 201);
  assert.equal(made.body.name, "laptop");
  assert.equal((await call("GET", "/machines", undefined, made.body.token)).status, 200, "the new token is accepted");

  const listed = await call("GET", "/tokens");
  assert.deepEqual(listed.body.map((t: { name: string }) => t.name), ["config", "laptop"]);
  assert.ok(!listed.text.includes(made.body.token), "a listing never shows a value");
  assert.ok(!db.query("SELECT token_hash FROM api_tokens").some((row) => (row as { token_hash: string }).token_hash === made.body.token), "the new token is stored as a hash");

  const [used] = db.query("SELECT last_used_at FROM api_tokens WHERE name = 'laptop'") as { last_used_at: string | null }[];
  assert.ok(used!.last_used_at !== null, "a use is recorded");
  assert.equal((await call("DELETE", "/tokens/laptop")).status, 204);
  assert.equal((await call("GET", "/machines", undefined, made.body.token)).status, 401, "a revoked token is refused");
  assert.equal((await call("GET", "/machines")).status, 200, "the other token still works");
});

test("API tokens: the last working token cannot be revoked, and a revoked name stays revoked", async (t) => {
  const { call } = await setupWith(t);
  assert.equal((await call("DELETE", "/tokens/config")).status, 409, "the only working token is kept");
  const made = await call("POST", "/tokens", { name: "spare" });
  assert.equal((await call("DELETE", "/tokens/config")).status, 204);
  assert.equal((await call("GET", "/machines")).status, 401, "the config token is revoked");
  assert.equal((await call("GET", "/machines", undefined, made.body.token)).status, 200);
  assert.equal((await call("POST", "/tokens", { name: "spare" }, made.body.token)).status, 409, "a name in use is refused");
});

test("API tokens: a revoked config token stays refused across a restart", async (t) => {
  const { call, db, config } = await setupWith(t);
  const spare = await call("POST", "/tokens", { name: "spare" });
  assert.equal((await call("DELETE", "/tokens/config")).status, 204);
  // a restart: a new server over the same database, with the same config.json
  const restarted = serve(t, db, config);
  assert.equal((await restarted.call("GET", "/machines")).status, 401, "the revoked config token is still refused");
  assert.equal((await restarted.call("GET", "/machines", undefined, spare.body.token)).status, 200, "the other token still works");
  assert.deepEqual((await restarted.call("GET", "/tokens", undefined, spare.body.token)).body.map((t: { name: string; revoked_at: string | null }) => [t.name, t.revoked_at !== null]), [["config", true], ["spare", false]]);
});

test("API tokens: a config token changed in config.json replaces the old one, which is then refused", async (t) => {
  const { call, db, config } = await setupWith(t);
  const spare = await call("POST", "/tokens", { name: "spare" });
  const NEW = randomBytes(32).toString("base64url");
  const changed = serve(t, db, { ...config, token: NEW } as Config);
  assert.equal((await changed.call("GET", "/machines", undefined, TOKEN)).status, 401, "the old config token is refused");
  assert.equal((await changed.call("GET", "/machines", undefined, NEW)).status, 200, "the new config token works");
  assert.equal((await changed.call("GET", "/machines", undefined, spare.body.token)).status, 200, "the other token still works");
  const [configRows] = db.query("SELECT COUNT(*) AS n FROM api_tokens WHERE name = 'config'") as { n: number }[];
  assert.equal(configRows!.n, 1, "the config row is replaced, not added to");
});
