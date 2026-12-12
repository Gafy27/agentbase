import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { seal } from "../credentials/vault.ts";
import { MemoryConfig } from "../memory/memory.ts";
import { createOrg, migrate, putConnection } from "../storage/store.ts";
import { startSession } from "./start.ts";
import { LaunchInput, planLaunch } from "./launch.ts";

const KEY = randomBytes(32);
const cfg = { modelProxyUrl: "https://models.test", tools: { env: {} }, memory: MemoryConfig.parse({}) };

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  const user = randomUUID();
  await db.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'owner@acme.test', 'x')", [user]);
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [org.id, user]);
  await putConnection(db, org.id, "e2b", "default", seal(KEY, "e2b-test-key"));
  const session = await startSession(db, org.id, { queueCap: 10, text: "hello", user });
  const [message] = (await db.query("SELECT id FROM messages WHERE session_id = $1", [session.id])).rows as { id: string }[];
  const base = { org: org.id, session: session.id, message: message!.id, user, harness: "claude-code", model: "claude-sonnet-5-5", bot: null, shared: false, brief: null, harness_session_id: null };
  return { db, base };
}

test("a turn and an interactive launch for one session get the same environment keys, servers and permissions (P18.1 L1, L3)", async () => {
  const { db, base } = await setup();
  const turn = await planLaunch(db, cfg, LaunchInput.parse({ ...base, text: "hello" }));
  const interactive = await planLaunch(db, cfg, LaunchInput.parse({ ...base, text: null }));
  assert.deepEqual(Object.keys(interactive.env), Object.keys(turn.env));
  assert.deepEqual(interactive.spec.mcp_servers, turn.spec.mcp_servers);
  assert.deepEqual(interactive.spec.permissions, turn.spec.permissions);
  assert.equal(turn.prompt, "hello");
  assert.equal(interactive.prompt, "", "an interactive session has no prompt");
});

test("a harness with no model credential throws before any placeholder is minted (P10.1 D5)", async () => {
  const { db, base } = await setup();
  await assert.rejects(planLaunch(db, cfg, LaunchInput.parse({ ...base, harness: "codex", text: "hello" })), /no model credential/);
  assert.deepEqual((await db.query("SELECT count(*)::int AS n FROM model_tokens")).rows, [{ n: 0 }]);
});
