import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { seal } from "../credentials/vault.ts";
import { createMachine, mintPlaceholder, saveToolConnection } from "../storage/store.ts";
import { tempDb } from "../test-db.ts";
import { Config } from "../config.ts";
import { createGateway } from "./core.ts";
import firecrawlDefinition from "../connectors/firecrawl/definition.ts";
import { listen, request } from "./test-http.ts";

const SANDBOX = { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null } as const;
const KEY = randomBytes(32);
const FIRECRAWL_KEY = "fc-real-key";
const FIRECRAWL_HOST = "agentbase-firecrawl.test";

interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders }

/** A stand-in upstream: records each request and answers 200. */
async function upstream() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"success":true}');
    });
  });
  return { seen, url: await listen(server), server };
}

async function setup() {
  const db = tempDb();
  const user = db.user;
  const machine = createMachine(db, user, "dev", SANDBOX).machine.id;
  const firecrawlApi = await upstream();
  const connectors = Config.parse({
    connectors: { AGENTBASE_FIRECRAWL_URL: `https://${FIRECRAWL_HOST}`, AGENTBASE_FIRECRAWL_UPSTREAM: firecrawlApi.url },
  }).connectors;
  const gateway = createGateway(db, { AGENTBASE_SECRET_KEY: KEY, ...connectors }, [firecrawlDefinition]);
  const url = await listen(gateway);
  const personal = await saveToolConnection(db, user, { connector: "firecrawl", account: "", sealed: seal(KEY, FIRECRAWL_KEY) });
  const placeholder = mintPlaceholder(db, user, machine, "firecrawl", personal);
  const close = () => { for (const s of [gateway, firecrawlApi.server]) { s.close(); s.closeAllConnections(); } db.close(); };
  return { db, url, placeholder, firecrawlApi, close };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

test("Firecrawl: the placeholder is swapped for the sealed key and the placeholder is never forwarded (P12.1 D9, L1)", async () => {
  const t = await setup();
  const res = await request(t.url, FIRECRAWL_HOST, "POST", "/v1/scrape", { ...bearer(t.placeholder), "x-api-key": t.placeholder }, "{}");
  assert.equal(res.status, 200);
  assert.equal(t.firecrawlApi.seen[0]!.headers.authorization, `Bearer ${FIRECRAWL_KEY}`);
  assert.equal(t.firecrawlApi.seen[0]!.headers["x-api-key"], undefined);
  t.close();
});

test("a placeholder works only on its own connector's host, and other routes are refused in that connector's shape (L2, D2, D10)", async () => {
  const t = await setup();
  const notRoute = await request(t.url, FIRECRAWL_HOST, "POST", "/v1/unknown", bearer(t.placeholder), "{}");
  assert.equal(notRoute.status, 404);
  const doubled = await request(t.url, FIRECRAWL_HOST, "POST", "//v1/scrape", bearer(t.placeholder), "{}");
  assert.equal(doubled.status, 400);
  assert.equal(t.firecrawlApi.seen.length, 0, "no refused request reached Firecrawl");
  t.close();
});
