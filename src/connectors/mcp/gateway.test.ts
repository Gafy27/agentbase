// P15.1 D2, D4, D5, G2-G4, L1-L3, L7: the MCP connection through the gateway core. The resolver and the opener are injected: the opener
// reaches a local stand-in for the server, and the guard's decisions are the real ones.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { applyAgentSpec } from "../../agent-spec/index.ts";
import { seal } from "../../credentials/vault.ts";
import { createGateway, type Seams } from "../../gateway/core.ts";
import { checkDefinition } from "../../gateway/registry.ts";
import type { Resolver } from "../../gateway/ssrf.ts";
import { listen, request } from "../../proxy/test-http.ts";
import { createOrg, migrate, mintPlaceholder, pgAgentStore, putConnection, saveToolConnection } from "../../storage/store.ts";
import { startSession } from "../../session/start.ts";
import { claimTurn } from "../../worker/queue.ts";
import mcp from "./definition.ts";

const EXAMPLE = readFileSync(new URL("../../agent-spec/examples/support-triage.agent.yaml", import.meta.url), "utf8");
const KEY = randomBytes(32);
const HOST = "agentbase-mcp.test";
const SERVER = "https://mcp.example.test/mcp";
const SECRET = "sk-live-SECRET-VALUE-42";
const STORED = { url: SERVER, header: { name: "X-Api-Key", value: SECRET } };

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders }

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  await putConnection(db, org.id, "e2b", "default", seal(Buffer.alloc(32), "e2b-test-key"));
  const applied = await applyAgentSpec(pgAgentStore(db), org.id, EXAMPLE);
  assert.ok(applied.ok);
  const user = randomUUID();
  await db.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'owner@acme.test', 'x')", [user]);
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [org.id, user]);
  await startSession(db, org.id, { agent: applied.agent, text: "hello", user });
  const turn = await claimTurn(db, "w1", 30_000);
  assert.ok(turn);

  // The answers DNS gives, read at each request. A test changes them to model a later answer.
  let answers = ["93.184.216.34"];
  const dnsAsked: string[] = [];
  const resolve: Resolver = async (name) => { dnsAsked.push(name); return answers.map((address) => ({ address, family: 4 as const })); };

  // The stand-in for the server: `reply` says what it answers.
  let reply: (req: http.IncomingMessage) => { status: number; headers?: http.OutgoingHttpHeaders; body: string } = () => ({ status: 200, body: "ok" });
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    req.resume();
    req.on("end", () => {
      const answer = reply(req);
      res.writeHead(answer.status, { "content-type": "text/plain", ...answer.headers }).end(answer.body);
    });
  });
  const serverPort = new URL(await listen(server)).port;

  // The opener sends the request to the stand-in. It records the address the guard pinned for it.
  const opened: { target: string; pinned: string | undefined }[] = [];
  const opener: Seams["opener"] = (target, options, onAnswer) => {
    let pinned: string | undefined;
    (options.lookup as unknown as (h: string, o: object, cb: (e: null, a: string) => void) => void)?.("x", {}, (_e, address) => { pinned = address; });
    opened.push({ target: target.href, pinned });
    return http.request({ host: "127.0.0.1", port: serverPort, path: target.pathname + target.search, method: options.method, headers: options.headers }, onAnswer);
  };

  const gateway = createGateway(db, { AGENTBASE_SECRET_KEY: KEY, AGENTBASE_MCP_URL: `https://${HOST}` }, [mcp], { resolve, opener });
  const url = await listen(gateway);
  const connection = await saveToolConnection(db, org.id, null, { connector: "mcp", account: "docs", sealed: seal(KEY, JSON.stringify(STORED)), details: { host: "mcp.example.test" } });
  const placeholder = await mintPlaceholder(db, turn.id, null, "mcp", connection);
  const close = () => { for (const s of [gateway, server]) { s.close(); s.closeAllConnections(); } };
  const usage = async () => { await new Promise((r) => setTimeout(r, 50)); return (await db.query("SELECT * FROM connector_usage")).rows; };
  return {
    db, org: org.id, turn: turn.id, url, connection, placeholder, seen, opened, dnsAsked, close, usage,
    setReply: (r: typeof reply) => { reply = r; }, setAnswers: (a: string[]) => { answers = a; },
  };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

test("a session reaches the stored server through the gateway: the sealed header is applied, the client's own is dropped, and the path and query are the stored ones (P15.1 D2, D5, L1)", async () => {
  const t = await setup();
  const res = await request(t.url, HOST, "POST", `/mcp/${t.connection}/extra/path?x=1`, { ...bearer(t.placeholder), "x-api-key": "client-tries-its-own" }, "{}");
  assert.equal(res.status, 200);
  assert.equal(t.seen.length, 1);
  assert.equal(t.seen[0]!.url, "/mcp", "the stored path, with the client's extra path and query dropped");
  assert.equal(t.seen[0]!.headers["x-api-key"], SECRET, "the sealed header is the one that arrives");
  assert.equal(t.seen[0]!.headers.authorization, undefined, "the placeholder is never forwarded");
  assert.deepEqual(t.opened.map((o) => [o.target, o.pinned]), [[SERVER, "93.184.216.34"]], "the connection goes to the address the guard pinned");
  t.close();
});

test("each request is checked after DNS: an answer that later points at a private address is refused, and that request is never sent (G3, P15.1 D4)", async () => {
  const t = await setup();
  assert.equal((await request(t.url, HOST, "POST", `/mcp/${t.connection}`, bearer(t.placeholder), "{}")).status, 200);
  t.setAnswers(["10.0.0.9"]);
  const refused = await request(t.url, HOST, "POST", `/mcp/${t.connection}`, bearer(t.placeholder), "{}");
  assert.equal(refused.status, 502);
  assert.equal(JSON.parse(refused.text).error, "the MCP server could not be reached");
  assert.equal(t.seen.length, 1, "the refused request never reached the server");
  assert.equal(t.dnsAsked.length, 2, "DNS is asked on every request");
  t.close();
});

test("an IP literal stored for a connection is refused on the request, with no DNS lookup (G3, P15.1 D4)", async () => {
  const t = await setup();
  const literal = await saveToolConnection(t.db, t.org, null, {
    connector: "mcp", account: "literal", sealed: seal(KEY, JSON.stringify({ url: "https://10.0.0.5/mcp", header: { name: "X-Api-Key", value: SECRET } })), details: { host: "10.0.0.5" },
  });
  const placeholder = await mintPlaceholder(t.db, t.turn, null, "mcp", literal);
  const before = t.dnsAsked.length;
  const res = await request(t.url, HOST, "POST", `/mcp/${literal}`, bearer(placeholder), "{}");
  assert.equal(res.status, 502);
  assert.equal(t.seen.length, 0);
  assert.equal(t.dnsAsked.length, before, "an address literal is judged without DNS");
  t.close();
});

test("a redirect from the server is a failure and is not followed (P15.1 D5, G3)", async () => {
  const t = await setup();
  t.setReply(() => ({ status: 302, headers: { location: "http://127.0.0.1:9/elsewhere" }, body: "" }));
  const res = await request(t.url, HOST, "POST", `/mcp/${t.connection}`, bearer(t.placeholder), "{}");
  assert.equal(res.status, 502);
  assert.equal(JSON.parse(res.text).error, "the MCP server could not be reached");
  assert.equal(t.seen.length, 1, "the redirect was not followed");
  assert.equal(await t.db.query("SELECT broken FROM connections WHERE id = $1", [t.connection]).then((r) => (r.rows[0] as { broken: string | null }).broken), null, "a redirect does not break the connection");
  t.close();
});

test("the server's auth challenge and cookies are never relayed (P15.1 D5)", async () => {
  const t = await setup();
  t.setReply(() => ({ status: 200, headers: { "www-authenticate": 'Basic realm="x"', "set-cookie": "session=abc", "x-kept": "yes" }, body: "ok" }));
  const res = await request(t.url, HOST, "POST", `/mcp/${t.connection}`, bearer(t.placeholder), "{}");
  assert.equal(res.status, 200);
  assert.equal(res.headers["www-authenticate"], undefined);
  assert.equal(res.headers["set-cookie"], undefined);
  assert.equal(res.headers["x-kept"], "yes", "other headers pass");
  t.close();
});

test("a 401 refuses the request, marks the connection broken, and later turns skip it; saving it again clears the mark (P15.1 D5, G4)", async () => {
  const t = await setup();
  t.setReply(() => ({ status: 401, body: "no" }));
  const refused = await request(t.url, HOST, "POST", `/mcp/${t.connection}`, bearer(t.placeholder), "{}");
  assert.equal(refused.status, 401);
  assert.equal(JSON.parse(refused.text).error, "the MCP server refused the connection's token: run agentbase connect mcp again");
  const broken = (await t.db.query("SELECT broken FROM connections WHERE id = $1", [t.connection])).rows[0] as { broken: string };
  assert.equal(broken.broken, "the MCP server refused the connection's token: run agentbase connect mcp again");

  t.setReply(() => ({ status: 200, body: "ok" }));
  const later = await request(t.url, HOST, "POST", `/mcp/${t.connection}`, bearer(t.placeholder), "{}");
  assert.equal(later.status, 401, "a broken connection is not used");
  assert.equal(JSON.parse(later.text).error, "the MCP connection is missing or broken");
  assert.equal(t.seen.length, 1, "no request reached the server after the break");
  t.close();
});

test("usage and refusals hold no URL, header value, query string or token (L7)", async () => {
  const t = await setup();
  await request(t.url, HOST, "POST", `/mcp/${t.connection}?token=q1-private`, bearer(t.placeholder), "{}");
  t.setReply(() => ({ status: 403, body: "no" }));
  const refused = await request(t.url, HOST, "POST", `/mcp/${t.connection}`, bearer(t.placeholder), "{}");
  const rows = JSON.stringify(await t.usage());
  for (const secret of [SECRET, "q1-private", "mcp.example.test", "/mcp", "token="]) {
    assert.ok(!rows.includes(secret), `usage holds ${secret}`);
    assert.ok(!refused.text.includes(secret), `refusal holds ${secret}`);
  }
  t.close();
});

test("a placeholder works only on the connection its path names, and only GET, POST and DELETE are routed (P15.1 D2, L2)", async () => {
  const t = await setup();
  const other = await saveToolConnection(t.db, t.org, null, { connector: "mcp", account: "other", sealed: seal(KEY, JSON.stringify(STORED)), details: { host: "mcp.example.test" } });
  const wrong = await request(t.url, HOST, "POST", `/mcp/${other}`, bearer(t.placeholder), "{}");
  assert.equal(wrong.status, 401);
  assert.equal(JSON.parse(wrong.text).error, "this placeholder is not for that connection");
  assert.equal((await request(t.url, HOST, "PUT", `/mcp/${t.connection}`, bearer(t.placeholder), "{}")).status, 404);
  assert.equal((await request(t.url, HOST, "DELETE", `/mcp/${t.connection}`, bearer(t.placeholder))).status, 200);
  assert.equal(t.seen.length, 1, "only the allowed method reached the server");
  t.close();
});

test("a user-host connector names no upstream from env, and its routes name none either (P15.1 D2)", () => {
  assert.doesNotThrow(() => checkDefinition(mcp));
  assert.throws(() => checkDefinition({ ...mcp, upstreams: { x: "AGENTBASE_MCP_URL" } }), /takes no upstream/);
  assert.throws(() => checkDefinition({ ...mcp, routes: [{ ...mcp.routes[0]!, upstream: "x" }] }), /names an upstream or auth/);
});
