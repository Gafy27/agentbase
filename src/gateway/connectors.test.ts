import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { seal } from "../credentials/vault.ts";
import { createMachine, mintPlaceholder, saveToolConnection } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { Config } from "../config.ts";
import { createGateway } from "./core.ts";
import firecrawlDefinition from "../connectors/firecrawl/definition.ts";
import githubDefinition from "../connectors/github/definition.ts";
import { listen, request, type Reply } from "./test-http.ts";

const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const KEY = randomBytes(32);
const FIRECRAWL_KEY = "fc-real-key";
const FIRECRAWL_HOST = "agentbase-firecrawl.test";
const GITHUB_HOST = "agentbase-github.test";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }

/** A stand-in upstream: records each request and answers with `reply`. */
async function upstream(reply: (req: http.IncomingMessage, body: string) => { status: number; headers?: http.OutgoingHttpHeaders; body: string }) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => { body += c; });
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const answer = reply(req, body);
      res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
      res.end(answer.body);
    });
  });
  return { seen, url: await listen(server), server };
}

/** GitHub's installation-token endpoint: it checks the App's JWT, and refuses installation 999. */
const mintReply = (req: http.IncomingMessage, minted: { n: number }) => {
  const [head, claims, sig] = (req.headers.authorization ?? "").replace("Bearer ", "").split(".");
  const signed = verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), createPublicKey(publicKey), Buffer.from(sig ?? "", "base64url"));
  assert.ok(signed, "the App's JWT is signed with its key");
  assert.equal(JSON.parse(Buffer.from(claims!, "base64url").toString()).iss, "42");
  const installation = (req.url ?? "").match(/installations\/(\d+)/)?.[1];
  if (installation === "999") return { status: 404, body: '{"message":"Not Found"}' };
  minted.n += 1;
  return { status: 201, body: JSON.stringify({ token: `ghs_${minted.n}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }) };
};

async function setup() {
  const db = tempDb();
  const user = db.user;
  const machine = createMachine(db, user, "dev", SANDBOX).machine.id;

  const minted = { n: 0 };
  const firecrawlApi = await upstream(() => ({ status: 200, body: '{"success":true}' }));
  const github = await upstream((req) => ({ status: 200, body: `${req.method} ${req.url}` }));
  const api = await upstream((req, body) => {
    if (req.url?.endsWith("/access_tokens")) return mintReply(req, minted);
    return { status: 200, headers: { link: `<${api.url}/repositories?page=2>; rel="next"` }, body: "[]" };
  });
  const connectors = Config.parse({
    connectors: {
      AGENTBASE_FIRECRAWL_URL: `https://${FIRECRAWL_HOST}`, AGENTBASE_FIRECRAWL_UPSTREAM: firecrawlApi.url,
      AGENTBASE_GITHUB_URL: `https://${GITHUB_HOST}`, AGENTBASE_GITHUB_UPSTREAM: github.url, AGENTBASE_GITHUB_API_UPSTREAM: api.url,
      AGENTBASE_GITHUB_APP_ID: "42", AGENTBASE_GITHUB_APP_KEY: privateKey,
    },
  }).connectors;
  const proxy = createGateway(db, { AGENTBASE_SECRET_KEY: KEY, ...connectors }, [firecrawlDefinition, githubDefinition]);
  const url = await listen(proxy);

  const personal = await saveToolConnection(db, user, { connector: "firecrawl", account: "", sealed: seal(KEY, FIRECRAWL_KEY) });
  const installed = await saveToolConnection(db, user, {
    connector: "github", account: "acme", details: { installation_id: 123, repositories: [{ id: 1, full_name: "acme/web" }, { id: 2, full_name: "acme/api" }] },
  });
  const gone = await saveToolConnection(db, user, { connector: "github", account: "gone", details: { installation_id: 999, repositories: [{ id: 3, full_name: "gone/repo" }] } });
  const webOnly = [{ id: 1, full_name: "acme/web" }];
  // A connection chosen with write access (the access is set when it is connected).
  const writer = await saveToolConnection(db, user, {
    connector: "github", account: "writer", details: { installation_id: 123, repositories: webOnly }, access: "write",
  });
  const placeholders = {
    firecrawl: await mintPlaceholder(db, user, machine, "firecrawl", personal),
    github: await mintPlaceholder(db, user, machine, "github", installed, { repositories: webOnly, access: "read" }),
    push: await mintPlaceholder(db, user, machine, "github", writer, { repositories: webOnly, access: "write" }),
    gone: await mintPlaceholder(db, user, machine, "github", gone, { repositories: [{ id: 3, full_name: "gone/repo" }], access: "read" }),
  };
  const close = () => { for (const s of [proxy, firecrawlApi.server, github.server, api.server]) { s.close(); s.closeAllConnections(); } db.close(); };
  return { db, user, machine, url, placeholders, firecrawlApi, github, api, minted, close };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const basic = (token: string) => ({ authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` });
const json = (r: Reply) => JSON.parse(r.text) as Record<string, unknown>;

test("Firecrawl: the placeholder is swapped for the sealed key and the placeholder is never forwarded (P12.1 D9, L1)", async () => {
  const t = await setup();
  const res = await request(t.url, FIRECRAWL_HOST, "POST", "/v1/scrape", { ...bearer(t.placeholders.firecrawl), "x-api-key": t.placeholders.firecrawl }, "{}");
  assert.equal(res.status, 200);
  assert.equal(t.firecrawlApi.seen[0]!.headers.authorization, `Bearer ${FIRECRAWL_KEY}`);
  assert.equal(t.firecrawlApi.seen[0]!.headers["x-api-key"], undefined);
  t.close();
});

test("a placeholder works only on its own connector's host, and other routes are refused in that connector's shape (L2, D2, D10)", async () => {
  const t = await setup();
  const wrongHost = await request(t.url, GITHUB_HOST, "GET", "/acme/web.git/info/refs?service=git-upload-pack", basic(t.placeholders.firecrawl));
  assert.equal(wrongHost.status, 401);
  assert.equal(json(wrongHost).message, "this placeholder belongs to another connector");
  const notRoute = await request(t.url, FIRECRAWL_HOST, "POST", "/v1/unknown", bearer(t.placeholders.firecrawl), "{}");
  assert.equal(notRoute.status, 404);
  assert.equal(json(notRoute).success, false);
  const doubled = await request(t.url, FIRECRAWL_HOST, "POST", "//v1/scrape", bearer(t.placeholders.firecrawl), "{}");
  assert.equal(doubled.status, 400);
  assert.equal(t.firecrawlApi.seen.length, 0, "no refused request reached Firecrawl");
  t.close();
});

test("GitHub: a git fetch goes to github.com with a token limited to the placeholder's repositories; the placeholder is not forwarded (D6, D7, L5)", async () => {
  const t = await setup();
  const res = await request(t.url, GITHUB_HOST, "GET", "/acme/web.git/info/refs?service=git-upload-pack", basic(t.placeholders.github));
  assert.equal(res.status, 200);
  const sent = t.github.seen[0]!;
  assert.equal(sent.url, "/acme/web.git/info/refs?service=git-upload-pack");
  assert.equal(sent.headers.authorization, `Basic ${Buffer.from("x-access-token:ghs_1").toString("base64")}`);
  const mint = t.api.seen.find((s) => s.method === "POST")!;
  assert.deepEqual(JSON.parse(mint.body), {
    repository_ids: [1], permissions: { contents: "read", pull_requests: "read", issues: "read" },
  });
  assert.ok(!res.text.includes("ghs_1") && !JSON.stringify(t.github.seen).includes(t.placeholders.github));
  t.close();
});

test("GitHub: REST goes under /api/v3 to the API host with one reused token; app and installation-token paths are refused (D6, D7)", async () => {
  const t = await setup();
  const pulls = await request(t.url, GITHUB_HOST, "GET", "/api/v3/repos/acme/web/pulls", { authorization: `token ${t.placeholders.github}` });
  assert.equal(pulls.status, 200);
  assert.equal(t.api.seen.at(-1)!.url, "/repos/acme/web/pulls");
  assert.equal(t.api.seen.at(-1)!.headers.authorization, "Bearer ghs_1");
  await request(t.url, GITHUB_HOST, "POST", "/api/graphql", { authorization: `token ${t.placeholders.github}` }, JSON.stringify({ query: "query { viewer { login } }" }));
  assert.equal(t.api.seen.at(-1)!.url, "/graphql");
  assert.equal((await request(t.url, GITHUB_HOST, "POST", "/api/v3/app/installations/123/access_tokens", { authorization: `token ${t.placeholders.github}` }, "{}")).status, 404);
  assert.equal((await request(t.url, GITHUB_HOST, "DELETE", "/api/v3/installation/token", { authorization: `token ${t.placeholders.github}` })).status, 404);
  assert.equal(t.minted.n, 1, "one token served the requests");
  t.close();
});

test("a pagination link that names GitHub's API is rewritten to the gateway, so the client never leaves it (D7)", async () => {
  const t = await setup();
  const res = await request(t.url, GITHUB_HOST, "GET", "/api/v3/repos/acme/web/pulls", { authorization: `token ${t.placeholders.github}` });
  assert.equal(res.headers.link, `<https://${GITHUB_HOST}/api/v3/repositories?page=2>; rel="next"`);
  t.close();
});

test("an installation GitHub refuses breaks its connection, and the placeholder stops working (D6, D11)", async () => {
  const t = await setup();
  const res = await request(t.url, GITHUB_HOST, "GET", "/gone/repo.git/info/refs?service=git-upload-pack", basic(t.placeholders.gone));
  assert.equal(res.status, 401);
  assert.match(json(res).message as string, /no longer available/);
  const [row] = t.db.query("SELECT broken FROM connections WHERE account = 'gone'") as { broken: string | null }[];
  assert.match(row!.broken ?? "", /404/);
  assert.equal((await request(t.url, GITHUB_HOST, "GET", "/gone/repo.git/info/refs?service=git-upload-pack", basic(t.placeholders.gone))).status, 401);
  t.close();
});

const pkt = (text: string) => `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;
const pushBody = (ref: string) => `${pkt(`${"0".repeat(40)} ${"a".repeat(40)} ${ref}\0report-status`)}0000PACK-bytes`;
const receivePack = { "content-type": "application/x-git-receive-pack-request" };

test("GitHub push with write access: an agent's branch is forwarded whole; main, tags and a refused body never reach GitHub or mint a token (user rules)", async () => {
  const t = await setup();
  const path = "/acme/web.git/git-receive-pack";
  const push = (ref: string) => request(t.url, GITHUB_HOST, "POST", path, { ...basic(t.placeholders.push), ...receivePack }, pushBody(ref));
  const onMain = await push("refs/heads/main");
  assert.equal(onMain.status, 403);
  assert.match(json(onMain).message as string, /branches under agentbase\//);
  assert.equal((await push("refs/tags/v1")).status, 403);
  assert.equal(t.minted.n, 0, "a refused push mints no token");
  assert.equal(t.github.seen.length, 0, "a refused push reaches GitHub in no form");
  const onBranch = await push("refs/heads/agentbase/fix-login");
  assert.equal(onBranch.status, 200);
  assert.equal(t.github.seen.length, 1);
  assert.equal(t.github.seen[0]!.body, pushBody("refs/heads/agentbase/fix-login"), "the bytes read for the check go on unchanged");
  assert.equal(t.minted.n, 1);
  t.close();
});

test("GitHub writes with write access: pull requests and comments pass; merges, ref updates and GraphQL merges are refused before reaching GitHub (user rules)", async () => {
  const t = await setup();
  const headers = { ...bearer(t.placeholders.push), "content-type": "application/json" };
  const opened = await request(t.url, GITHUB_HOST, "POST", "/api/v3/repos/acme/web/pulls", headers, '{"head":"agentbase/x","base":"main"}');
  assert.equal(opened.status, 200);
  assert.equal((await request(t.url, GITHUB_HOST, "PUT", "/api/v3/repos/acme/web/pulls/1/merge", headers, "{}")).status, 403);
  assert.equal((await request(t.url, GITHUB_HOST, "PATCH", "/api/v3/repos/acme/web/git/refs/heads/main", headers, '{"sha":"x","force":true}')).status, 403);
  const gql = (query: string) => request(t.url, GITHUB_HOST, "POST", "/api/graphql", headers, JSON.stringify({ query }));
  assert.equal((await gql("query { viewer { login } }")).status, 200);
  assert.equal((await gql('mutation { createPullRequest(input: {repositoryId: "r"}) { pullRequest { number } } }')).status, 200);
  assert.equal((await gql('mutation { mergePullRequest(input: {pullRequestId: "p"}) { clientMutationId } }')).status, 403);
  assert.deepEqual(t.api.seen.map((s) => s.url).filter((u) => !u.endsWith("/access_tokens")), ["/repos/acme/web/pulls", "/graphql", "/graphql"]);
  t.close();
});
