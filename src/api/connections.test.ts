// P12.1 D4, D5, D9, D12: tool connections through the API. The GitHub device flow runs against a stand-in for GitHub.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { newSecret } from "../storage/entities.ts";
import { createOrg, hashSecret, migrate } from "../storage/store.ts";
import { createServer } from "./server.ts";

/** This service's App, as the API process reads it (P15.2 D7): its public identity and addresses, never the private key. */
const GITHUB: Record<string, string> = {
  AGENTBASE_GITHUB_URL: "https://github.test", AGENTBASE_GITHUB_UPSTREAM: "https://github.test", AGENTBASE_GITHUB_API_UPSTREAM: "https://api.github.test",
  AGENTBASE_GITHUB_CLIENT_ID: "Iv1.test", AGENTBASE_GITHUB_APP_ID: "42", AGENTBASE_GITHUB_APP_SLUG: "agentbase-test",
};

/** A stand-in for GitHub: the device flow authorizes on the second poll, and the person can reach one installation of this App and one of another. */
function fakeGitHub() {
  const calls: string[] = [];
  let polls = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.origin}${url.pathname}`);
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/login/device/code") return reply({ device_code: "dev-1", user_code: "ABCD-1234", verification_uri: "https://github.test/login/device", interval: 1, expires_in: 900 });
    if (url.pathname === "/login/oauth/access_token") return reply(++polls === 1 ? { error: "authorization_pending" } : { access_token: "ghu_user_secret" });
    if (url.pathname === "/user/installations") return reply({ installations: [{ id: 555, app_id: 42, account: { login: "acme" } }, { id: 777, app_id: 99, account: { login: "other" } }] });
    if (url.pathname === "/user/installations/555/repositories") return reply({ repositories: [{ id: 1, full_name: "acme/web" }, { id: 2, full_name: "acme/api" }] });
    return reply({ message: "not here" }, 404);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

async function setup(env: Record<string, string> = GITHUB) {
  const db = new PGlite();
  await migrate(db);
  const acme = await createOrg(db, "acme");
  const secret = randomBytes(32);
  const gh = fakeGitHub();
  const server = createServer(db, { pollMs: 10, secret, env, fetch: gh.fetch }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const caller = (bearer: string) => async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${bearer}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => undefined) as any };
  };
  const person = async (email: string, role: string) => {
    const { id } = (await db.query("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [email])).rows[0] as { id: string };
    await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [acme.id, id, role]);
    const token = newSecret();
    await db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [id, acme.id, hashSecret(token)]);
    return caller(token);
  };
  return { db, server, gh, owner: await person("owner@acme.test", "owner"), member: await person("member@acme.test", "member"), admin: await person("admin@acme.test", "admin") };
}

test("a Firecrawl key is sealed on arrival and never returned; the list shows its kind, not its value (P12.1 D9, D12)", async () => {
  const t = await setup();
  const added = await t.owner("POST", "/connections", { connector: "firecrawl", key: "fc-plain-key" });
  assert.equal(added.status, 201);
  const listed = await t.owner("GET", "/connections");
  assert.deepEqual(listed.body.map((c: { connector: string; scope: string }) => [c.connector, c.scope]), [["firecrawl", "personal"]]);
  assert.ok(!JSON.stringify(listed.body).includes("fc-plain-key"));
  const [row] = (await t.db.query("SELECT sealed FROM connections WHERE connector = 'firecrawl'")).rows as { sealed: Buffer }[];
  assert.ok(!Buffer.from(row!.sealed).includes("fc-plain-key"), "the stored bytes are sealed");
  t.server.close();
});

test("GitHub's device flow lists only the App's installations the person reaches, and the user token is never stored (P12.1 D5)", async () => {
  const t = await setup();
  const started = await t.owner("POST", "/github-connects", { scope: "personal" });
  assert.equal(started.status, 201);
  assert.equal(started.body.user_code, "ABCD-1234");
  const id = `/github-connects/${started.body.id}`;
  assert.deepEqual((await t.owner("POST", id)).body, { status: "pending" });
  const ready = await t.owner("POST", id);
  assert.equal(ready.body.status, "ready");
  assert.deepEqual(ready.body.installations, [{ id: 555, account: "acme", repositories: [{ id: 1, full_name: "acme/web" }, { id: 2, full_name: "acme/api" }] }]);
  assert.equal(ready.body.install_url, "https://github.test/apps/agentbase-test/installations/new");

  const picked = await t.owner("POST", `${id}/install`, { installation: 555, repositories: [1] });
  assert.equal(picked.status, 201);
  assert.deepEqual(picked.body, { id: picked.body.id, connector: "github", scope: "personal", account: "acme", access: "read" }, "read is the default");
  const [row] = (await t.db.query("SELECT details FROM connections WHERE connector = 'github'")).rows as Record<string, unknown>[];
  assert.deepEqual(row, { details: { installation_id: 555, repositories: [{ id: 1, full_name: "acme/web" }] } });
  assert.ok(!JSON.stringify(await t.db.query("SELECT * FROM connections")).includes("ghu_user_secret"), "the user token is not kept");
  assert.equal((await t.owner("POST", `${id}/install`, { installation: 555, repositories: [1] })).status, 404, "a finished flow is gone");
  assert.equal((await t.owner("GET", "/connections")).body[0].repository_count, 1);
  t.server.close();
});

test("a person cannot finish another person's device flow, and an installation or repository they cannot reach is refused (D4, D5)", async () => {
  const t = await setup();
  const started = await t.owner("POST", "/github-connects", { scope: "personal" });
  assert.equal((await t.member("POST", `/github-connects/${started.body.id}`)).status, 404);
  await t.owner("POST", `/github-connects/${started.body.id}`);
  await t.owner("POST", `/github-connects/${started.body.id}`);
  assert.equal((await t.owner("POST", `/github-connects/${started.body.id}/install`, { installation: 777, repositories: [1] })).status, 404, "not an installation of this App");
  assert.equal((await t.owner("POST", `/github-connects/${started.body.id}/install`, { installation: 555, repositories: [99] })).status, 404, "not a repository of it");
  t.server.close();
});

test("org connections are changed only by an owner or admin, and another person's personal connection is not found (L8, D4)", async () => {
  const t = await setup();
  assert.equal((await t.member("POST", "/connections", { connector: "firecrawl", scope: "org", key: "k" })).status, 403);
  assert.equal((await t.member("POST", "/github-connects", { scope: "org" })).status, 403);
  assert.equal((await t.admin("POST", "/connections", { connector: "firecrawl", scope: "org", key: "org-key" })).status, 201);
  const orgRow = (await t.owner("GET", "/connections")).body[0];
  assert.equal(orgRow.scope, "org");
  assert.equal((await t.member("DELETE", `/connections/${orgRow.id}`)).status, 403, "a member cannot remove the org's connection");
  assert.equal((await t.member("GET", "/connections")).body.length, 1, "a member sees the org's connection");

  await t.member("POST", "/connections", { connector: "firecrawl", key: "member-key" });
  const memberRow = (await t.member("GET", "/connections")).body.find((c: { scope: string }) => c.scope === "personal");
  assert.equal((await t.owner("DELETE", `/connections/${memberRow.id}`)).status, 404, "another person's personal connection is not found");
  assert.equal((await t.owner("GET", "/connections")).body.length, 1, "the owner lists the org's only");
  assert.equal((await t.owner("DELETE", `/connections/${orgRow.id}`)).status, 204);
  t.server.close();
});

test("GitHub connections are refused when the service has no App configured (P12.1 D5)", async () => {
  const t = await setup({});
  assert.equal((await t.owner("POST", "/github-connects", { scope: "personal" })).status, 409);
  t.server.close();
});

test("the generic connect routes run the same device flow for any connector that has one: GET /connectors names the kinds, and /connect/:connector starts, polls and finishes it (P15.2 D10)", async () => {
  const t = await setup();
  assert.deepEqual((await t.owner("GET", "/connectors")).body.map((c: { name: string; connect: string }) => [c.name, c.connect]), [
    ["firecrawl", "secret"], ["github", "device"], ["bitbucket", "secret"], ["mcp", "upstream"],
  ]);
  const started = await t.owner("POST", "/connect/github", { scope: "personal" });
  assert.equal(started.status, 201);
  const flow = `/connect/github/${started.body.id}`;
  assert.deepEqual((await t.owner("POST", flow)).body, { status: "pending" });
  const ready = await t.owner("POST", flow);
  assert.equal(ready.body.status, "ready");
  assert.deepEqual(ready.body.access, ["read", "write"]);
  assert.deepEqual(ready.body.options, [{ id: 555, name: "acme", items: [{ id: 1, name: "acme/web" }, { id: 2, name: "acme/api" }] }]);
  const saved = await t.owner("POST", flow, { group: 555, items: [1], access: "write" });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.account, "acme");
  const [row] = (await t.db.query("SELECT access, details FROM connections WHERE connector = 'github'")).rows as Record<string, unknown>[];
  assert.deepEqual(row, { access: "write", details: { installation_id: 555, repositories: [{ id: 1, full_name: "acme/web" }] } });
  assert.equal((await t.owner("POST", flow, { group: 555, items: [1], access: "write" })).status, 404, "a flow is spent once it is saved");
  t.server.close();
});
