// The route table on web Request and Response, with no Node server: the same API the local server (server.ts) and the Worker run.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Config } from "../config.ts";
import { tempDb } from "../test-db.ts";
import { createApi } from "./routes.ts";

const TOKEN = randomBytes(32).toString("base64url");

function api(t: { after(fn: () => void): void }) {
  const db = tempDb();
  t.after(() => db.close());
  const config = Config.parse({ dataDir: db.dir, token: TOKEN, sealKey: randomBytes(32).toString("base64") });
  return createApi(db, { config, secret: Buffer.alloc(32, 1) });
}

const get = (path: string, token = TOKEN) => new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${token}` } });

test("GET /agents answers a web Request with the registered agents", async (t) => {
  const response = await api(t).handle(get("/agents"));
  assert.equal(response.status, 200);
  const agents = (await response.json()) as { name: string; models: unknown[] }[];
  assert.ok(agents.length > 0, "the registry has agents");
  for (const agent of agents) {
    assert.equal(typeof agent.name, "string");
    assert.ok(Array.isArray(agent.models));
  }
});

test("a call without the config's token is a bare 401, and an unknown path is a 404 with a JSON error", async (t) => {
  const routes = api(t);
  const refused = await routes.handle(get("/agents", "not-the-token"));
  assert.equal(refused.status, 401);
  assert.equal(await refused.text(), "");
  const missing = await routes.handle(get("/no-such-route"));
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "not found" });
});

test("a body that fails its zod schema is a 400 that names the issues", async (t) => {
  const response = await api(t).handle(new Request("http://localhost/machines", {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ name: 42 }),
  }));
  assert.equal(response.status, 400);
  const body = (await response.json()) as { error: string; issues: unknown[] };
  assert.equal(body.error, "invalid request");
  assert.ok(body.issues.length > 0);
});
