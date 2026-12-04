import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { applyAgentSpec } from "../agent-spec/index.ts";
import { open, seal } from "../credentials/vault.ts";
import { newSecret } from "../storage/entities.ts";
import { createKey, createOrg, hashSecret, migrate, pgAgentStore, putConnection } from "../storage/store.ts";
import { readFileSync } from "node:fs";
import { createServer } from "./server.ts";

const count = async (db: PGlite) => ((await db.query("SELECT count(*)::int AS n FROM subscriptions")).rows[0] as { n: number }).n;
const EXAMPLE = readFileSync(new URL("../agent-spec/examples/support-triage.agent.yaml", import.meta.url), "utf8");
const TOKEN = "sk-ant-oat01-subscription-token";

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  await putConnection(db, org.id, "e2b", "default", seal(Buffer.alloc(32), "e2b-test-key")); // a session needs a sandbox connection (P14.1 D3)
  const applied = await applyAgentSpec(pgAgentStore(db), org.id, EXAMPLE);
  assert.ok(applied.ok);
  const { id: userId } = (await db.query("INSERT INTO users (email, password_hash) VALUES ('owner@acme.test', 'x') RETURNING id")).rows[0] as { id: string };
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [org.id, userId]);
  // A live CLI token for that user in that org (P1.4 D4, P9.1 Q53): stored hashed, like the one `login` issues.
  const cli = newSecret();
  await db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [userId, org.id, hashSecret(cli)]);
  const { key: orgKey } = await createKey(db, org.id, null);
  const secret = randomBytes(32);
  const server = createServer(db, { pollMs: 10, secret }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, path: string, token: string, body?: unknown) => fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { db, org, applied, userId, cli, orgKey, secret, server, call };
}

test("only a person can connect a subscription; an organization key is refused (P3.3 D2)", async () => {
  const t = await setup();
  try {
    const res = await t.call("POST", "/subscriptions", t.orgKey, { provider: "anthropic", token: TOKEN });
    assert.equal(res.status, 403);
    assert.equal(await count(t.db), 0);
  } finally { t.server.close(); }
});

test("a person's subscription is stored encrypted, never echoed, and used only for that person's sessions (P3.3 D1, D4)", async () => {
  const t = await setup();
  try {
    const res = await t.call("POST", "/subscriptions", t.cli, { provider: "anthropic", token: TOKEN });
    assert.equal(res.status, 201);
    const body = await res.text();
    assert.equal(body.includes(TOKEN), false, "the reply never carries the token");

    const [row] = (await t.db.query("SELECT sealed FROM subscriptions")).rows as { sealed: Uint8Array }[];
    assert.equal(Buffer.from(row!.sealed).includes(TOKEN), false, "the database holds no plain token");
    assert.equal(open(t.secret, Buffer.from(row!.sealed)), TOKEN);

    const made = await t.call("POST", "/sessions", t.cli, { agent: "support-triage", message: "hi" });
    assert.equal(made.status, 201);
    const { id } = await made.json() as { id: string };
    assert.deepEqual((await t.db.query("SELECT user_id FROM sessions WHERE id = $1", [id])).rows, [{ user_id: t.userId }]);

    const viaKey = await t.call("POST", "/sessions", t.orgKey, { agent: "support-triage", message: "hi" });
    const keyId = (await viaKey.json() as { id: string }).id;
    assert.deepEqual((await t.db.query("SELECT user_id FROM sessions WHERE id = $1", [keyId])).rows, [{ user_id: null }]);
  } finally { t.server.close(); }
});

test("a malformed subscription token is refused before anything is stored", async () => {
  const t = await setup();
  try {
    const res = await t.call("POST", "/subscriptions", t.cli, { provider: "anthropic", token: "not-a-token" });
    assert.equal(res.status, 400);
    assert.equal(await count(t.db), 0);
  } finally { t.server.close(); }
});
