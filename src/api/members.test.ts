// P9.1: memberships, roles, keys that act as their creator, org switch, session privacy, the org's model key, and the audit log.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { AuthError, signup } from "../auth/auth.ts";
import { seal } from "../credentials/vault.ts";
import { newSecret } from "../storage/entities.ts";
import { connectSubscription, createInvite, createKey, createOrg, hashSecret, migrate, payers, putConnection } from "../storage/store.ts";
import { createServer } from "./server.ts";

const EXAMPLE = readFileSync(new URL("../agent-spec/examples/support-triage.agent.yaml", import.meta.url), "utf8");
const PASSWORD = "correct horse battery staple";

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const [acme, other] = [await createOrg(db, "acme"), await createOrg(db, "other")];
  await putConnection(db, acme.id, "e2b", "default", seal(Buffer.alloc(32), "e2b-test-key")); // a session needs a sandbox connection (P14.1 D3)
  const secret = randomBytes(32);
  const server = createServer(db, { pollMs: 10, secret }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const caller = (bearer: string) => async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${bearer}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => undefined) as any };
  };
  /** A person with a role in an org and a CLI token that works in it (Q53). */
  const person = async (org: { id: string }, email: string, role: string) => {
    const { id } = (await db.query("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [email])).rows[0] as { id: string };
    await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [org.id, id, role]);
    const token = newSecret();
    await db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [id, org.id, hashSecret(token)]);
    return { id, token, call: caller(token) };
  };
  const owner = await person(acme, "owner@acme.test", "owner");
  assert.equal((await owner.call("POST", "/agents", { yaml: EXAMPLE })).status, 200);
  return { db, acme, other, secret, server, person, caller, owner };
}

type T = Awaited<ReturnType<typeof setup>>;
const auditActions = async (t: T) => ((await t.owner.call("GET", "/audit")).body as { action: string }[]).map((a) => a.action);

test("roles: a member adds nobody, an admin adds members, an owner adds admins, and nobody adds an owner (P9.1 D2)", async () => {
  const t = await setup();
  const admin = await t.person(t.acme, "admin@acme.test", "admin");
  const member = await t.person(t.acme, "member@acme.test", "member");
  assert.equal((await member.call("POST", "/members", { email: "a@acme.test" })).status, 403);
  assert.equal((await admin.call("POST", "/members", { email: "b@acme.test" })).status, 201);
  assert.equal((await admin.call("POST", "/members", { email: "c@acme.test", role: "admin" })).status, 403, "an admin adds members only");
  assert.equal((await t.owner.call("POST", "/members", { email: "c@acme.test", role: "admin" })).status, 201);
  assert.equal((await t.owner.call("POST", "/members", { email: "d@acme.test", role: "owner" })).status, 403, "ownership is handed over by changing a role");
  assert.equal((await t.owner.call("POST", "/members", { email: "b@acme.test" })).status, 409, "the same address is not added twice");
  assert.equal((await member.call("GET", "/members")).body.length, 3, "anyone in the org lists its members");
  t.server.close();
});

test("a person added by email who has an account joins now; one who has none joins when they sign up, with no personal org (P9.1 D1, D6)", async () => {
  const t = await setup();
  await t.person(t.other, "sam@example.com", "owner");
  const existing = await t.owner.call("POST", "/members", { email: "Sam@Example.com" });
  assert.deepEqual(existing.body, { email: "sam@example.com", status: "added" });

  const pending = await t.owner.call("POST", "/members", { email: "dana@example.com", role: "admin" });
  assert.deepEqual(pending.body, { email: "dana@example.com", status: "pending" });
  const dana = await signup(t.db, { email: "dana@example.com", password: PASSWORD });
  const rows = (await t.db.query("SELECT o.name, m.role FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1", [dana])).rows;
  assert.deepEqual(rows, [{ name: "acme", role: "admin" }], "she is in acme and has no org named after her email");

  const stranger = await signup(t.db, { email: "stranger@example.com", password: PASSWORD });
  assert.deepEqual((await t.db.query("SELECT o.name, m.role FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1", [stranger])).rows,
    [{ name: "stranger@example.com", role: "owner" }], "an address nobody added still gets its own org");
  t.server.close();
});

test("the operator's owner invite gives an org its first person, once, and a revoked or used code fails (P9.1 D6)", async () => {
  const t = await setup();
  const rift = await createOrg(t.db, "rift");
  const { code } = await createInvite(t.db, rift.id, null, "owner", null, 7);
  const ada = await signup(t.db, { email: "ada@example.com", password: PASSWORD, invite: code });
  assert.deepEqual((await t.db.query("SELECT role FROM memberships WHERE user_id = $1 AND org_id = $2", [ada, rift.id])).rows, [{ role: "owner" }]);
  assert.equal((await t.db.query("SELECT 1 FROM orgs WHERE name = 'ada@example.com'")).rows.length, 0, "no personal org");
  await assert.rejects(signup(t.db, { email: "bob@example.com", password: PASSWORD, invite: code }), AuthError);
  assert.equal((await t.db.query("SELECT 1 FROM users WHERE email = 'bob@example.com'")).rows.length, 0, "a refused invite makes no account");
  t.server.close();
});

test("an org always has an owner: the last one cannot leave, be removed or be demoted (P9.1 L4)", async () => {
  const t = await setup();
  const admin = await t.person(t.acme, "admin@acme.test", "admin");
  assert.equal((await t.owner.call("DELETE", `/members/${t.owner.id}`)).status, 409);
  assert.equal((await t.owner.call("PATCH", `/members/${t.owner.id}`, { role: "member" })).status, 409);
  assert.equal((await admin.call("PATCH", `/members/${admin.id}`, { role: "owner" })).status, 403, "only an owner changes a role");
  assert.equal((await t.owner.call("PATCH", `/members/${admin.id}`, { role: "owner" })).status, 204);
  assert.equal((await t.owner.call("DELETE", `/members/${t.owner.id}`)).status, 204, "with a second owner the first may leave");
  assert.equal((await t.owner.call("GET", "/agents")).status, 401, "and has no access after leaving");
  assert.equal((await admin.call("DELETE", `/members/${admin.id}`)).status, 409, "now the admin is the last owner");
  t.server.close();
});

test("removing a member cuts everything in one step: token, keys, sessions, their invites, and their subscription for this org (P9.1 G4, D6)", async () => {
  const t = await setup();
  const admin = await t.person(t.acme, "admin@acme.test", "admin");
  const member = await t.person(t.acme, "member@acme.test", "member");
  await connectSubscription(t.db, member.id, "anthropic", seal(t.secret, "sk-ant-oat01-x"), new Date(Date.now() + 60_000));
  assert.equal((await payers(t.db, t.acme.id, member.id, "anthropic")).subscription, true);
  const key = (await member.call("POST", "/keys", {})).body.key as string;
  const session = (await member.call("POST", "/sessions", { agent: "support-triage", message: "hi" })).body.id as string;

  assert.equal((await admin.call("DELETE", `/members/${admin.id}`)).status, 204, "an admin may leave");
  assert.equal((await member.call("DELETE", `/members/${t.owner.id}`)).status, 403, "a member removes nobody else");
  assert.equal((await t.owner.call("DELETE", `/members/${member.id}`)).status, 204);

  assert.equal((await member.call("GET", "/agents")).status, 401, "the token stops working");
  assert.equal((await t.caller(key)("GET", "/agents")).status, 401, "so does the key they made");
  assert.deepEqual((await t.db.query("SELECT status FROM sessions WHERE id = $1", [session])).rows, [{ status: "stopped" }]);
  assert.equal((await payers(t.db, t.acme.id, member.id, "anthropic")).subscription, false, "their plan no longer reaches this org");
  assert.equal(((await t.db.query("SELECT count(*)::int AS n FROM subscriptions")).rows[0] as { n: number }).n, 1, "it stays theirs");
  const actions = await auditActions(t);
  assert.ok(actions.includes("member.remove") && actions.includes("member.leave"));
  t.server.close();
});

test("a key acts as the person who made it, expires, and never manages members, keys or providers (P9.1 D4)", async () => {
  const t = await setup();
  const member = await t.person(t.acme, "member@acme.test", "member");
  assert.equal((await member.call("POST", "/keys", { expires_in_days: 366 })).status, 400, "365 days is the longest");
  const made = (await member.call("POST", "/keys", {})).body as { id: string; key: string };
  const key = t.caller(made.key);

  assert.deepEqual((await key("GET", "/me")).body, { org: t.acme.id, user: member.id, role: "member", via: "key" });
  const session = (await key("POST", "/sessions", { agent: "support-triage", message: "hi" })).body.id as string;
  assert.deepEqual((await t.db.query("SELECT user_id FROM sessions WHERE id = $1", [session])).rows, [{ user_id: member.id }], "the session names its payer");
  assert.deepEqual((await t.db.query("SELECT user_id FROM messages WHERE session_id = $1", [session])).rows, [{ user_id: member.id }]);

  for (const [method, path, body] of [["POST", "/members", { email: "x@acme.test" }], ["POST", "/keys", {}], ["GET", "/keys"], ["POST", "/providers", { provider: "e2b", key: "k" }]] as const) {
    assert.equal((await key(method, path, body)).status, 403, `${method} ${path}`);
  }
  const listed = (await member.call("GET", "/keys")).body as { id: string; last_used_at: string | null }[];
  assert.ok(listed[0]?.last_used_at, "each use updates the last-used time");

  await t.db.query("UPDATE api_keys SET expires_at = now() - interval '1 second'");
  assert.equal((await key("GET", "/me")).status, 401);
  assert.equal((await t.owner.call("DELETE", `/keys/${made.id}`)).status, 204, "an owner revokes anyone's key");
  assert.equal((await t.owner.call("DELETE", `/keys/${made.id}`)).status, 404);
  t.server.close();
});

test("a person in two orgs works in the one their token names, and switches with a command (P9.1 D1, Q53)", async () => {
  const t = await setup();
  const member = await t.person(t.acme, "member@acme.test", "member");
  const side = (await member.call("POST", "/orgs", { name: "side" })).body as { id: string };
  assert.equal((await member.call("POST", "/orgs", { name: "side" })).status, 409, "org names are unique");
  assert.deepEqual(((await member.call("GET", "/orgs")).body as { name: string; role: string }[]).map((o) => [o.name, o.role]), [["acme", "member"], ["side", "owner"]]);
  assert.equal((await member.call("GET", "/me")).body.org, t.acme.id);
  assert.equal((await member.call("POST", `/orgs/${side.id}/switch`)).status, 204);
  assert.deepEqual(((await member.call("GET", "/me")).body), { org: side.id, user: member.id, role: "owner", via: "token" });
  assert.equal((await member.call("POST", `/orgs/${t.other.id}/switch`)).status, 404, "not a member there");
  assert.equal((await t.caller((await createKey(t.db, t.acme.id, member.id)).key)("POST", `/orgs/${side.id}/switch`)).status, 403, "a key belongs to one org");
  t.server.close();
});

test("a session's content is its creator's; owners and admins see its status and may stop it; other members see nothing (P9.1 D5)", async () => {
  const t = await setup();
  const admin = await t.person(t.acme, "admin@acme.test", "admin");
  const ana = await t.person(t.acme, "ana@acme.test", "member");
  const ben = await t.person(t.acme, "ben@acme.test", "member");
  const id = (await ana.call("POST", "/sessions", { agent: "support-triage", message: "private" })).body.id as string;

  for (const who of [ben, admin, t.owner]) {
    assert.equal((await who.call("GET", `/sessions/${id}/events`)).status, 404, "nobody else reads the content");
    assert.equal((await who.call("POST", `/sessions/${id}/messages`, { message: "hi" })).status, 404, "nor prompts it");
  }
  assert.equal((await ben.call("GET", `/sessions/${id}`)).status, 404);
  assert.equal((await ben.call("POST", `/sessions/${id}/stop`)).status, 404);
  assert.equal((await admin.call("GET", `/sessions/${id}`)).status, 200);
  assert.equal((await admin.call("POST", `/sessions/${id}/stop`)).body.status, "stopped");
  assert.equal((await ana.call("GET", `/sessions/${id}/events`)).status, 200, "the creator reads it (the stream ends because the session did)");
  t.server.close();
});

test("the org's own model key: owners and admins set it, it pays when no subscription does, and it is never shown (P9.1 D3, D8)", async () => {
  const t = await setup();
  const member = await t.person(t.acme, "member@acme.test", "member");
  const KEY = "sk-ant-api03-org-secret";
  assert.equal((await member.call("POST", "/model-keys", { provider: "anthropic", key: KEY })).status, 403);
  assert.deepEqual(await payers(t.db, t.acme.id, member.id, "anthropic"), { subscription: false, api_key: false });

  assert.equal((await t.owner.call("POST", "/model-keys", { provider: "anthropic", key: KEY })).status, 201);
  assert.deepEqual(await payers(t.db, t.acme.id, null, "anthropic"), { subscription: false, api_key: true }, "a turn with no person can use it");
  const listed = JSON.stringify((await member.call("GET", "/model-keys")).body);
  assert.ok(listed.includes("anthropic") && !listed.includes(KEY));
  const [row] = (await t.db.query("SELECT sealed FROM model_keys")).rows as { sealed: Uint8Array }[];
  assert.ok(!Buffer.from(row!.sealed).includes(KEY), "sealed in the database");

  assert.equal((await member.call("DELETE", "/model-keys/anthropic")).status, 403);
  assert.equal((await t.owner.call("DELETE", "/model-keys/anthropic")).status, 204);
  assert.equal((await t.owner.call("DELETE", "/model-keys/anthropic")).status, 404);

  assert.equal((await member.call("GET", "/audit")).status, 403, "members do not read the audit log");
  const log = JSON.stringify((await t.owner.call("GET", "/audit")).body);
  assert.ok(log.includes("model_key.set") && log.includes("model_key.remove"));
  assert.ok(!log.includes(KEY), "no secret reaches the audit log (L5)");
  t.server.close();
});

test("people who were in an org before memberships become its owner, and old keys get a creator and an expiry (P9.1 D1, D4)", async () => {
  const db = new PGlite();
  await migrate(db);
  const org = await createOrg(db, "old");
  const { id } = (await db.query("INSERT INTO users (org_id, email, password_hash) VALUES ($1, 'old@example.com', 'x') RETURNING id", [org.id])).rows[0] as { id: string };
  const bare = await createOrg(db, "bare");
  const { id: bareKey } = await createKey(db, bare.id, null);
  const { id: oldKey } = await createKey(db, org.id, null);
  await db.query("UPDATE api_keys SET user_id = NULL");
  await migrate(db);
  await migrate(db); // running it again changes nothing
  assert.deepEqual((await db.query("SELECT role, status FROM memberships WHERE user_id = $1", [id])).rows, [{ role: "owner", status: "active" }]);
  assert.deepEqual((await db.query("SELECT user_id FROM api_keys WHERE id = $1", [oldKey])).rows, [{ user_id: id }]);
  assert.deepEqual((await db.query("SELECT user_id FROM api_keys WHERE id = $1", [bareKey])).rows, [{ user_id: null }], "an org with nobody keeps a key with no person");

  await db.query("UPDATE memberships SET status = 'removed' WHERE user_id = $1", [id]);
  await migrate(db);
  assert.deepEqual((await db.query("SELECT status FROM memberships WHERE user_id = $1", [id])).rows, [{ status: "removed" }], "a removed person is not brought back");
});
