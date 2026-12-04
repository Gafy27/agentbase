import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { applyAgentSpec } from "../agent-spec/index.ts";
import { seal } from "../credentials/vault.ts";
import { connectSubscription, createOrg, migrate, mintPlaceholder, pgAgentStore, putConnection, stopSession } from "../storage/store.ts";
import { startSession } from "../session/start.ts";
import { claimTurn, endTurn } from "../worker/queue.ts";
import { createProxy, ProxyConfig } from "./proxy.ts";
import { listen, request } from "./test-http.ts";

const EXAMPLE = readFileSync(new URL("../agent-spec/examples/support-triage.agent.yaml", import.meta.url), "utf8");
const KEY = randomBytes(32);
const TOKEN = "sk-ant-oat01-real-token";
const USER = randomUUID();

const STREAM_HEAD = "event: ping\n\n";
const STREAM_TAIL = "event: done\n\n";
const STREAM = STREAM_HEAD + STREAM_TAIL;

const MODEL_PUBLIC = "https://agentbase-model.test";
const MODEL_HOST = new URL(MODEL_PUBLIC).host;

/** A stand-in provider: records the headers it saw and streams two events a moment apart. */
async function provider() {
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(STREAM_HEAD);
    setTimeout(() => res.end(STREAM_TAIL), 50);
  });
  return { seen, url: await listen(server), server };
}

async function setup(config: Partial<Record<string, unknown>> = {}) {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  await putConnection(db, org.id, "e2b", "default", seal(Buffer.alloc(32), "e2b-test-key")); // a session needs a sandbox connection (P14.1 D3)
  const applied = await applyAgentSpec(pgAgentStore(db), org.id, EXAMPLE);
  assert.ok(applied.ok);
  await db.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'owner@acme.test', 'x')", [USER]);
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [org.id, USER]);
  await connectSubscription(db, USER, "anthropic", seal(KEY, TOKEN), new Date(Date.now() + 60_000));
  const upstream = await provider();
  const proxy = createProxy(db, ProxyConfig.parse({
    AGENTBASE_SECRET_KEY: KEY.toString("base64"), AGENTBASE_MODEL_PROXY_URL: MODEL_PUBLIC, AGENTBASE_ANTHROPIC_UPSTREAM: upstream.url, ...config,
  }));
  const url = await listen(proxy);
  const session = await startSession(db, org.id, { agent: applied.agent, text: "hello", user: USER });
  const turn = await claimTurn(db, "w1", 30_000);
  assert.ok(turn);
  const placeholder = await mintPlaceholder(db, turn.id, USER, "anthropic");
  const call = (path = "/v1/messages", headers: Record<string, string> = { authorization: `Bearer ${placeholder}` }) =>
    request(url, MODEL_HOST, "POST", path, { "anthropic-beta": "oauth-2025-04-20", ...headers }, "{}");
  const close = () => { for (const server of [proxy, upstream.server]) { server.close(); server.closeAllConnections(); } };
  return { db, org, session, turn, placeholder, upstream, url, call, close };
}

test("a placeholder is swapped for the real token, other headers pass unchanged and the stream arrives as it is sent (D5, D7, L4)", async () => {
  const t = await setup();
  const res = await t.call();
  assert.equal(res.status, 200);
  assert.equal(res.text, STREAM);
  assert.equal(t.upstream.seen[0]!.authorization, `Bearer ${TOKEN}`);
  assert.equal(t.upstream.seen[0]!["anthropic-beta"], "oauth-2025-04-20");
  // The same placeholder in x-api-key is accepted and not forwarded.
  await t.call("/v1/messages/count_tokens", { "x-api-key": t.placeholder });
  assert.equal(t.upstream.seen[1]!["x-api-key"], undefined);
  t.close();
});

test("each request writes one row of numbers and nothing else (D10, L3)", async () => {
  const t = await setup();
  await t.call();
  await new Promise((r) => setTimeout(r, 50));
  const rows = (await t.db.query("SELECT * FROM model_usage")).rows as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], total_ms: 0, ttfb_ms: 0, created_at: 0 }, {
    message_id: t.turn.id, provider: "anthropic", route: "/v1/messages", status: 200, ttfb_ms: 0, total_ms: 0, bytes_in: 2, bytes_out: STREAM.length, created_at: 0,
  });
  assert.ok(!JSON.stringify(rows).includes(TOKEN));
  t.close();
});

test("a request on a host that no connector answers on is refused (P12.1 D1)", async () => {
  const t = await setup();
  assert.equal((await request(t.url, "elsewhere.test", "POST", "/v1/messages", { authorization: `Bearer ${t.placeholder}` }, "{}")).status, 404);
  assert.equal(t.upstream.seen.length, 0);
  t.close();
});

test("unknown placeholders and other routes are refused in the provider's shape (D5, L2)", async () => {
  const t = await setup();
  const unknown = await t.call("/v1/messages", { authorization: `Bearer abm_${"x".repeat(43)}` });
  assert.equal(unknown.status, 401);
  assert.deepEqual(JSON.parse(unknown.text), { type: "error", error: { type: "authentication_error", message: "unknown placeholder, or its turn is over" } });
  assert.equal((await t.call("/v1/models")).status, 404);
  assert.equal(t.upstream.seen.length, 0, "nothing reached the provider");
  t.close();
});

test("a finished turn, a stopped session, and a removed subscription end access on the next request (G4, L6)", async () => {
  const done = await setup();
  assert.equal((await done.call()).status, 200);
  await endTurn(done.db, done.turn, "w1", { message: "done", session: "idle" });
  assert.equal((await done.call()).status, 401);
  done.close();

  const stopped = await setup();
  await stopSession(stopped.db, stopped.org.id, stopped.session.id);
  assert.equal((await stopped.call()).status, 401);
  stopped.close();

  const removed = await setup();
  await removed.db.query("DELETE FROM subscriptions");
  assert.equal((await removed.call()).status, 401);
  removed.close();
});

test("requests in flight per credential are capped, with a retry hint (D9)", async () => {
  const t = await setup({ AGENTBASE_PROXY_MAX_IN_FLIGHT: 1 });
  const first = t.call();
  await new Promise((r) => setTimeout(r, 10));
  const second = await t.call();
  assert.equal(second.status, 429);
  assert.equal(second.headers["retry-after"], "1");
  assert.equal((await first).status, 200);
  t.close();
});

test("a provider that cannot be reached is a provider-shaped error (D5)", async () => {
  const t = await setup();
  t.upstream.server.close();
  const res = await t.call();
  assert.equal(res.status, 502);
  assert.equal((JSON.parse(res.text) as { error: { type: string } }).error.type, "api_error");
  t.close();
});
