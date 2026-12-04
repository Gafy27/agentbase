// P15.2 D12.4: a test-only connector, registered beside the real ones, is served end to end by the unchanged core. It needs a folder of
// its own and one line in the registry's list, and nothing here changes the core.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { applyAgentSpec } from "../agent-spec/index.ts";
import { seal } from "../credentials/vault.ts";
import { createOrg, migrate, mintPlaceholder, pgAgentStore, putConnection, saveToolConnection } from "../storage/store.ts";
import { startSession } from "../session/start.ts";
import { claimTurn } from "../worker/queue.ts";
import { createGateway } from "./core.ts";
import { defineConnector } from "./definition.ts";
import { listen, request } from "../proxy/test-http.ts";

const EXAMPLE = readFileSync(new URL("../agent-spec/examples/support-triage.agent.yaml", import.meta.url), "utf8");
const KEY = randomBytes(32);
const HOST = "agentbase-example.test";
const SECRET = "ex-real-key";

const example = defineConnector({
  name: "example",
  host: "EXAMPLE_URL",
  upstreams: { api: "EXAMPLE_UPSTREAM" },
  routes: [{ methods: ["POST"], path: "/v1/echo/:kind", upstream: "api", operation: "echo", resource: "{kind}", auth: "bearer" }],
  credential: "sealed",
  refusal: { body: { error: "{message}" }, types: {} },
  messages: { missing: "the example connection is missing or broken", unreachable: "example could not be reached" },
  env: {
    EXAMPLE_URL: { schema: z.url().optional(), roles: ["proxy"] },
    EXAMPLE_UPSTREAM: { schema: z.url(), roles: ["proxy"] },
  },
  connect: "secret",
  hooks: () => ({}),
});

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

  const seen: { url: string; authorization: string | undefined }[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", authorization: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createGateway(db, { AGENTBASE_SECRET_KEY: KEY, EXAMPLE_URL: `https://${HOST}`, EXAMPLE_UPSTREAM: upstreamUrl }, [example]);
  const url = await listen(proxy);

  const connection = await saveToolConnection(db, org.id, null, { connector: "example", account: "", sealed: seal(KEY, SECRET) });
  const placeholder = await mintPlaceholder(db, turn.id, null, "example", connection);
  const close = () => { for (const s of [proxy, upstream]) { s.close(); s.closeAllConnections(); } };
  return { db, url, placeholder, seen, close, org: org.id, turn: turn.id };
}

test("a test-only connector is served end to end: the placeholder is swapped for the sealed key, and the usage names its resource (D12.4)", async () => {
  const t = await setup();
  const res = await request(t.url, HOST, "POST", "/v1/echo/hello", { authorization: `Bearer ${t.placeholder}` }, "{}");
  assert.equal(res.status, 200);
  assert.deepEqual(t.seen, [{ url: "/v1/echo/hello", authorization: `Bearer ${SECRET}` }]);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual((await t.db.query("SELECT connector, operation, resource, status FROM connector_usage")).rows, [
    { connector: "example", operation: "echo", resource: "hello", status: 200 },
  ]);
  t.close();
});

test("the test-only connector refuses what its routes do not name, in its own shape (D6, L2)", async () => {
  const t = await setup();
  const res = await request(t.url, HOST, "GET", "/v1/echo/hello", { authorization: `Bearer ${t.placeholder}` });
  assert.equal(res.status, 404);
  assert.deepEqual(JSON.parse(res.text), { error: "no such route" });
  assert.equal(t.seen.length, 0);
  t.close();
});

// P15.2 D11 (Step 0 of P15.1): one host shared by connections, the connection named in the path, which must be the placeholder's own.
const shared = defineConnector({
  name: "shared",
  host: "SHARED_URL",
  addressing: "host-and-connection",
  upstreams: { api: "SHARED_UPSTREAM" },
  routes: [{ methods: ["POST"], path: "/shared/:connection", upstream: "api", operation: "call", auth: "bearer" }],
  credential: "sealed",
  refusal: { body: { error: "{message}" }, types: {} },
  messages: { missing: "the shared connection is missing or broken", unreachable: "shared could not be reached" },
  env: {
    SHARED_URL: { schema: z.url().optional(), roles: ["proxy"] },
    SHARED_UPSTREAM: { schema: z.url(), roles: ["proxy"] },
  },
  connect: "secret",
  hooks: () => ({}),
});
const SHARED_HOST = "agentbase-shared.test";

test("host-and-connection: the path names the connection, and only the placeholder's own connection is served (P15.2 D11, L2)", async () => {
  const t = await setup();
  const seenShared: string[] = [];
  const upstream = http.createServer((req, res) => {
    seenShared.push(req.url ?? "");
    res.writeHead(200).end("ok");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createGateway(t.db, { AGENTBASE_SECRET_KEY: KEY, SHARED_URL: `https://${SHARED_HOST}`, SHARED_UPSTREAM: upstreamUrl }, [shared]);
  const url = await listen(proxy);
  const mine = await saveToolConnection(t.db, t.org, null, { connector: "shared", account: "one", sealed: seal(KEY, SECRET) });
  const other = await saveToolConnection(t.db, t.org, null, { connector: "shared", account: "two", sealed: seal(KEY, SECRET) });
  const placeholder = await mintPlaceholder(t.db, t.turn, null, "shared", mine);

  const ok = await request(url, SHARED_HOST, "POST", `/shared/${mine}`, { authorization: `Bearer ${placeholder}` }, "{}");
  assert.equal(ok.status, 200);
  assert.deepEqual(seenShared, [`/shared/${mine}`]);

  const wrong = await request(url, SHARED_HOST, "POST", `/shared/${other}`, { authorization: `Bearer ${placeholder}` }, "{}");
  assert.equal(wrong.status, 401);
  assert.equal(JSON.parse(wrong.text).error, "this placeholder is not for that connection");
  assert.equal(seenShared.length, 1, "the refused request never reached the upstream");
  for (const s of [proxy, upstream]) { s.close(); s.closeAllConnections(); }
  t.close();
});
