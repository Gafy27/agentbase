// P15.1 D1, D4, D8, G3, L6, L7: adding an MCP server through the API. The resolver is injected, so no test reaches live DNS.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { newSecret } from "../storage/entities.ts";
import { breakToolConnection, createOrg, hashSecret, migrate } from "../storage/store.ts";
import type { Resolver } from "../gateway/ssrf.ts";
import { createServer } from "./server.ts";

const SECRET_VALUE = "sk-live-SECRET-VALUE-42";
const PRIVATE_QUERY = "token=q1-private";
const PRIVATE_PATH = "/mcp/secret-path";

/** The names this test knows. Anything else resolves to nothing. */
const answers: Record<string, string[]> = {
  "mcp.example.test": ["93.184.216.34"],
  "inside.example.test": ["10.0.0.5"],
  "mixed.example.test": ["93.184.216.34", "192.168.1.9"],
};
const resolve: Resolver = async (name) => (answers[name] ?? []).map((address) => ({ address, family: 4 as const }));

async function setup() {
  const db = new PGlite();
  await migrate(db);
  const acme = await createOrg(db, "acme");
  const secret = randomBytes(32);
  const server = createServer(db, { pollMs: 10, secret, env: {}, resolve }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const caller = (bearer: string) => async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${bearer}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, body: (() => { try { return JSON.parse(text) as any; } catch { return undefined; } })() };
  };
  const person = async (email: string, role: string) => {
    const { id } = (await db.query("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [email])).rows[0] as { id: string };
    await db.query("INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)", [acme.id, id, role]);
    const token = newSecret();
    await db.query("INSERT INTO tokens (user_id, org_id, kind, token_hash, expires_at) VALUES ($1, $2, 'cli', $3, now() + interval '1 day')", [id, acme.id, hashSecret(token)]);
    return caller(token);
  };
  return {
    db, server, owner: await person("owner@acme.test", "owner"), member: await person("member@acme.test", "member"),
    close: () => { server.close(); server.closeAllConnections(); },
  };
}

const add = (overrides: Record<string, unknown> = {}) => ({
  connector: "mcp", scope: "org", name: "docs", url: `https://mcp.example.test${PRIVATE_PATH}?${PRIVATE_QUERY}`,
  header: "X-Api-Key", value: SECRET_VALUE, ...overrides,
});

test("an owner adds an MCP server, and nothing but its host is ever listed or audited: no URL, query, header value or token (P15.1 D8, L7)", async () => {
  const t = await setup();
  const added = await t.owner("POST", "/connections", add());
  assert.equal(added.status, 201);
  assert.equal(added.body.host, "mcp.example.test");
  assert.equal(added.body.account, "docs");
  assert.ok(!added.text.includes(SECRET_VALUE) && !added.text.includes(PRIVATE_PATH) && !added.text.includes("q1-private"), "the reply holds no secret or path");

  const listed = await t.owner("GET", "/connections");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.map((r: any) => [r.connector, r.scope, r.account, r.host, r.broken]), [["mcp", "org", "docs", "mcp.example.test", null]]);
  assert.ok(!listed.text.includes(SECRET_VALUE) && !listed.text.includes(PRIVATE_PATH) && !listed.text.includes("q1-private"), "the list holds no secret or path");

  const audit = await t.db.query("SELECT action, target, detail FROM audit_log WHERE action = 'connection.add'");
  assert.deepEqual(audit.rows, [{ action: "connection.add", target: "mcp", detail: { scope: "org", account: "docs", host: "mcp.example.test" } }]);

  const sealed = (await t.db.query("SELECT sealed FROM connections WHERE connector = 'mcp'")).rows[0] as { sealed: Buffer };
  assert.ok(!Buffer.from(sealed.sealed).includes(SECRET_VALUE), "the value is sealed, not stored in clear");
  t.close();
});

test("a member adds a personal server; an org server needs an owner or an admin (P15.1 D1, L6)", async () => {
  const t = await setup();
  assert.equal((await t.member("POST", "/connections", add({ scope: "org" }))).status, 403);
  const mine = await t.member("POST", "/connections", add({ scope: "personal", name: "mine" }));
  assert.equal(mine.status, 201);
  assert.equal(mine.body.scope, "personal");
  const listed = await t.member("GET", "/connections");
  assert.deepEqual(listed.body.map((r: any) => [r.scope, r.account]), [["personal", "mine"]]);
  t.close();
});

test("the guard refuses a private, loopback, link-local or metadata address, or a name that does not resolve, when the server is added; nothing is stored (G3, P15.1 D4)", async () => {
  const t = await setup();
  const refused: [string, RegExp][] = [
    ["https://127.0.0.1/mcp", /private, loopback, link-local or metadata/],
    ["https://[::1]/mcp", /private, loopback/],
    ["https://169.254.169.254/latest", /metadata/],
    ["https://localhost/mcp", /refused/],
    ["https://metadata.google.internal/mcp", /refused/],
    ["https://inside.example.test/mcp", /private, loopback/],
    ["https://mixed.example.test/mcp", /private, loopback/],
    ["https://nowhere.example.test/mcp", /does not resolve/],
  ];
  for (const [url, why] of refused) {
    const res = await t.owner("POST", "/connections", add({ url }));
    assert.equal(res.status, 400, url);
    assert.match(res.body.error, /the address is not allowed/, url);
    assert.match(res.body.error, why, url);
    assert.ok(!res.text.includes("169.254") && !res.text.includes("127.0.0.1") && !res.text.includes("inside.example"), `the refusal does not echo the address: ${url}`);
  }
  assert.deepEqual((await t.owner("GET", "/connections")).body, []);
  t.close();
});

test("the input is checked before anything is sealed: https only, no user name, a header the gateway owns, a value on one line, a name that is a slug (P15.1 D1)", async () => {
  const t = await setup();
  const bad: Record<string, unknown>[] = [
    { url: "http://mcp.example.test/mcp" },
    { url: "https://user:pass@mcp.example.test/mcp" },
    { header: "Cookie" },
    { header: "Host" },
    { header: "bad header" },
    { value: "line one\nline two" },
    { value: "" },
    { name: "Docs Team" },
  ];
  for (const overrides of bad) {
    const res = await t.owner("POST", "/connections", add(overrides));
    assert.equal(res.status, 400, JSON.stringify(overrides));
    assert.ok(!res.text.includes(SECRET_VALUE), "a refusal never echoes the value");
  }
  assert.deepEqual((await t.owner("GET", "/connections")).body, []);
  t.close();
});

test("saving a server again under the same name replaces its value and clears its broken mark (P15.1 D5)", async () => {
  const t = await setup();
  const first = await t.owner("POST", "/connections", add());
  assert.equal(first.status, 201);
  await breakToolConnection(t.db, first.body.id, "the MCP server refused the connection's token (401)");
  assert.equal((await t.owner("GET", "/connections")).body[0].broken, "the MCP server refused the connection's token (401)");
  const again = await t.owner("POST", "/connections", add({ value: "sk-live-NEW-VALUE" }));
  assert.equal(again.status, 201);
  assert.equal(again.body.id, first.body.id, "the same connection is replaced, not duplicated");
  const listed = (await t.owner("GET", "/connections")).body;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].broken, null);
  t.close();
});

test("the service lists the fields a server takes, its value as a hidden one, so the CLI asks for exactly those (P15.1 D8)", async () => {
  const t = await setup();
  const mcp = (await t.owner("GET", "/connectors")).body.find((c: any) => c.name === "mcp");
  assert.equal(mcp.connect, "upstream");
  assert.deepEqual(mcp.fields.map((f: any) => [f.name, f.secret]), [["name", false], ["url", false], ["header", false], ["value", true]]);
  t.close();
});
