// P15.2 D12.4: a test-only connector, registered beside the real ones, is served end to end by the unchanged core. It needs a folder of
// its own and one line in the registry's list, and nothing here changes the core.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { seal } from "../credentials/vault.ts";
import { createMachine, mintPlaceholder, saveToolConnection } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { createGateway } from "./core.ts";
import { defineConnector } from "./definition.ts";
import { listen, request } from "./test-http.ts";

const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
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
  const db = tempDb();
  const user = db.user;
  const machine = createMachine(db, user, "dev", SANDBOX).machine.id;

  const seen: { url: string; authorization: string | undefined }[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", authorization: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createGateway(db, { AGENTBASE_SECRET_KEY: KEY, EXAMPLE_URL: `https://${HOST}`, EXAMPLE_UPSTREAM: upstreamUrl }, [example]);
  const url = await listen(proxy);

  const connection = await saveToolConnection(db, user, { connector: "example", account: "", sealed: seal(KEY, SECRET) });
  const placeholder = await mintPlaceholder(db, user, machine, "example", connection);
  const close = () => { for (const s of [proxy, upstream]) { s.close(); s.closeAllConnections(); } db.close(); };
  return { db, url, placeholder, seen, close, user, machine };
}

test("a test-only connector is served end to end: the placeholder is swapped for the sealed key (D12.4)", async () => {
  const t = await setup();
  const res = await request(t.url, HOST, "POST", "/v1/echo/hello", { authorization: `Bearer ${t.placeholder}` }, "{}");
  assert.equal(res.status, 200);
  assert.deepEqual(t.seen, [{ url: "/v1/echo/hello", authorization: `Bearer ${SECRET}` }]);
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
  const mine = await saveToolConnection(t.db, t.user, { connector: "shared", account: "one", sealed: seal(KEY, SECRET) });
  const other = await saveToolConnection(t.db, t.user, { connector: "shared", account: "two", sealed: seal(KEY, SECRET) });
  const placeholder = await mintPlaceholder(t.db, t.user, t.machine, "shared", mine);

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
