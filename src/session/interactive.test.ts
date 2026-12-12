import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { createServer } from "../api/server.ts";
import { seal } from "../credentials/vault.ts";
import { PROXIED } from "../harness/proxied.ts";
import { MemoryConfig } from "../memory/memory.ts";
import { newSecret } from "../storage/entities.ts";
import { ConflictError, createOrg, ForbiddenError, hashSecret, migrate, putModelKey, sendMessage } from "../storage/store.ts";
import { sweepInteractive } from "../worker/maintenance.ts";
import { claimTurn } from "../worker/queue.ts";
import { endClaudeSession, renewClaudeSession, startClaudeSession, type InteractiveConfig } from "./interactive.ts";

const KEY = randomBytes(32);
const cfg: InteractiveConfig = { modelProxyUrl: "https://models.test", tools: { env: {} }, memory: MemoryConfig.parse({}), leaseMs: 30_000 };

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "acme");
  const owner = randomUUID();
  await db.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'owner@acme.test', 'x')", [owner]);
  await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')", [org.id, owner]);
  await db.query("INSERT INTO machines (org_id, name, provider, state, provider_sandbox_id) VALUES ($1, 'box', 'instabox', 'running', 'ib-box')", [org.id]);
  await putModelKey(db, org.id, "anthropic", seal(KEY, "sk-test"), owner); // the org's key pays (P9.1 D3)
  return { db, org: org.id, owner };
}

const count = async (db: Awaited<ReturnType<typeof setup>>["db"], sql: string) => (await db.query(sql)).rows[0] as { n: number };

test("a start makes an interactive message with its lease, and the command names the session's conversation (P18.2 D1, D2, D6)", async () => {
  const { db, org, owner } = await setup();
  const start = await startClaudeSession(db, cfg, org, owner, "box");
  assert.equal(start.leaseSeconds, 30);
  assert.equal(start.sandboxId, "ib-box");
  const conversation = /--session-id '([^']+)'/.exec(start.command)?.[1];
  assert.ok(conversation, "the launch starts a new conversation");
  assert.match(start.command, /ANTHROPIC_BASE_URL='https:\/\/models\.test'/);
  const [message] = (await db.query("SELECT kind, state, lease_owner, user_id FROM messages WHERE id = $1", [start.messageId])).rows;
  assert.deepEqual(message, { kind: "interactive", state: "running", lease_owner: owner, user_id: owner });
  const [session] = (await db.query("SELECT harness_session_id FROM sessions WHERE id = $1", [start.sessionId])).rows;
  assert.deepEqual(session, { harness_session_id: conversation });
});

test("each refusal of a start is made before any row exists (P18.2 D1)", async () => {
  const { db, org, owner } = await setup();
  const sessions = () => count(db, "SELECT count(*)::int AS n FROM sessions");
  const refused = async (run: () => Promise<unknown>, reason: RegExp, error: new (message: string) => Error) => {
    await assert.rejects(run(), (err: Error) => err instanceof error && reason.test(err.message));
  };

  await db.query("UPDATE machines SET state = 'paused' WHERE name = 'box'");
  await refused(() => startClaudeSession(db, cfg, org, owner, "box"), /paused/, ConflictError);
  await db.query("UPDATE machines SET state = 'running' WHERE name = 'box'");

  await db.query("DELETE FROM model_keys WHERE org_id = $1", [org]);
  await refused(() => startClaudeSession(db, cfg, org, owner, "box"), /no subscription or org key/, ForbiddenError);
  await putModelKey(db, org, "anthropic", seal(KEY, "sk-test"), owner);

  const proxied = PROXIED["claude-code"];
  PROXIED["claude-code"] = null;
  try {
    await refused(() => startClaudeSession(db, cfg, org, owner, "box"), /no model credential/, ConflictError);
  } finally {
    PROXIED["claude-code"] = proxied;
  }
  assert.deepEqual(await sessions(), { n: 0 }, "no refusal left a session behind");
});

test("claimTurn never takes an interactive message, even one whose lease ran out (P18.2 D3, L2)", async () => {
  const { db, org, owner } = await setup();
  const start = await startClaudeSession(db, cfg, org, owner, "box");
  await db.query("UPDATE messages SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [start.messageId]);
  assert.equal(await claimTurn(db, "w1", 30_000), null);
  assert.deepEqual((await db.query("SELECT state, lease_owner FROM messages WHERE id = $1", [start.messageId])).rows, [{ state: "running", lease_owner: owner }]);
});

test("a chat message sent while the terminal is open queues behind it (L4)", async () => {
  const { db, org, owner } = await setup();
  const start = await startClaudeSession(db, cfg, org, owner, "box");
  const chat = await sendMessage(db, org, start.sessionId, "hello", undefined, owner, 10);
  assert.equal(chat.state, "queued");
});

test("renew extends the lease; end returns the session to idle, deletes the placeholders, and a repeated end changes nothing (P18.2 D4, L1)", async () => {
  const { db, org, owner } = await setup();
  const start = await startClaudeSession(db, cfg, org, owner, "box");
  const placeholders = () => count(db, `SELECT count(*)::int AS n FROM model_tokens WHERE message_id = '${start.messageId}'`);
  assert.ok((await placeholders()).n > 0, "the launch holds placeholders");

  await renewClaudeSession(db, cfg, start.messageId, owner);
  await endClaudeSession(db, start.messageId, owner);
  assert.deepEqual((await placeholders()), { n: 0 });
  assert.deepEqual((await db.query("SELECT state FROM messages WHERE id = $1", [start.messageId])).rows, [{ state: "done" }]);
  assert.deepEqual((await db.query("SELECT status FROM sessions WHERE id = $1", [start.sessionId])).rows, [{ status: "idle" }]);

  await endClaudeSession(db, start.messageId, owner); // a retried end is safe
  await assert.rejects(renewClaudeSession(db, cfg, start.messageId, owner), ConflictError, "an ended session cannot renew");
});

test("another person cannot renew or end someone's interactive session (P18.2 D4)", async () => {
  const { db, org, owner } = await setup();
  const start = await startClaudeSession(db, cfg, org, owner, "box");
  const stranger = randomUUID();
  await assert.rejects(renewClaudeSession(db, cfg, start.messageId, stranger));
  await assert.rejects(endClaudeSession(db, start.messageId, stranger));
  assert.deepEqual((await db.query("SELECT state FROM messages WHERE id = $1", [start.messageId])).rows, [{ state: "running" }]);
});

test("the sweep ends a session whose lease ran out and deletes its placeholders; a live one is left alone (P18.2 D5, L1)", async () => {
  const { db, org, owner } = await setup();
  const lost = await startClaudeSession(db, cfg, org, owner, "box");
  const live = await startClaudeSession(db, cfg, org, owner, "box");
  await db.query("UPDATE messages SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [lost.messageId]);

  assert.equal(await sweepInteractive(db), 1);
  assert.deepEqual((await db.query("SELECT state FROM messages WHERE id = $1", [lost.messageId])).rows, [{ state: "done" }]);
  assert.deepEqual((await count(db, `SELECT count(*)::int AS n FROM model_tokens WHERE message_id = '${lost.messageId}'`)), { n: 0 });
  assert.deepEqual((await db.query("SELECT state FROM messages WHERE id = $1", [live.messageId])).rows, [{ state: "running" }]);
  assert.equal(await sweepInteractive(db), 0, "a second sweep finds nothing");
});

test("the routes start, renew and end a session for a member, refuse a non-member at sign-in, and need a model proxy (P18.2 D1, D4)", async () => {
  const { db, org, owner } = await setup();
  const token = newSecret();
  await db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [owner, org, hashSecret(token)]);
  const outsider = newSecret();
  const stranger = randomUUID();
  await db.query("INSERT INTO users (id, email, password_hash) VALUES ($1, 'stranger@acme.test', 'x')", [stranger]);
  await db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [stranger, org, hashSecret(outsider)]);

  const serve = (modelProxyUrl?: string) => createServer(db, { secret: KEY, modelProxyUrl, leaseMs: 30_000, pollMs: 10 }).listen(0);
  const call = async (server: ReturnType<typeof serve>, key: string, method: string, path: string) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
    return { status: res.status, body: await res.json().catch(() => undefined) as Record<string, unknown> | undefined };
  };

  const server = serve("https://models.test");
  try {
    const started = await call(server, token, "POST", "/sandboxes/box/claude-session");
    assert.equal(started.status, 201);
    const messageId = started.body!.messageId as string;
    assert.equal(started.body!.sandboxId, "ib-box");
    assert.equal((await call(server, token, "POST", `/claude-session/${messageId}/renew`)).status, 204);
    assert.equal((await call(server, token, "POST", `/claude-session/${messageId}/end`)).status, 204);
    assert.equal((await call(server, token, "POST", `/claude-session/${messageId}/end`)).status, 204, "a repeated end is safe");
    assert.equal((await call(server, token, "POST", `/claude-session/${messageId}/renew`)).status, 409, "an ended session cannot renew");

    // A person with no active membership cannot sign in at all (401). Another member's session is not found, not refused.
    assert.equal((await call(server, outsider, "POST", "/sandboxes/box/claude-session")).status, 401);
    assert.equal((await call(server, outsider, "POST", `/claude-session/${messageId}/end`)).status, 401);
  } finally {
    server.close();
  }

  const unset = serve();
  try {
    assert.equal((await call(unset, token, "POST", "/sandboxes/box/claude-session")).status, 409);
  } finally {
    unset.close();
  }
});
