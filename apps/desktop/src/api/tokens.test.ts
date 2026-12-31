import { test } from "node:test";
import assert from "node:assert/strict";
import { createTokensApi } from "./tokens.ts";

const entry = { id: "t1", kind: "api", name: "ci", scopes: ["machines:read"], created_at: "2026-01-01T00:00:00.000Z", last_used_at: null, expires_at: null, revoked_at: null };

test("the list holds the API tokens that are not revoked, newest first", async () => {
  const tokens = [
    entry,
    { ...entry, id: "s1", kind: "session" },
    { ...entry, id: "r1", kind: "refresh" },
    { ...entry, id: "gone", revoked_at: "2026-01-02T00:00:00.000Z" },
    { ...entry, id: "t2" },
  ];
  const api = createTokensApi(async () => ({ status: 200, body: { tokens } }));
  assert.deepEqual((await api.list()).map((t) => t.id), ["t2", "t1"]);
});

test("creating sends the name, scopes and expiry, and returns the value", async () => {
  const seen: unknown[] = [];
  const api = createTokensApi(async (method, path, body) => {
    seen.push([method, path, body]);
    return { status: 201, body: { ...entry, token: "abk_owner.secret" } };
  });
  const made = await api.create({ name: " ci ", scopes: ["machines:read", "machines:read"], expires_in_days: 30 });
  assert.equal(made.token, "abk_owner.secret");
  assert.deepEqual(seen, [["POST", "/tokens", { name: "ci", scopes: ["machines:read"], expires_in_days: 30 }]]);
});

test("a token with no scope is not sent", async () => {
  let sent = false;
  const api = createTokensApi(async () => {
    sent = true;
    return { status: 201, body: null };
  });
  await assert.rejects(api.create({ name: "ci", scopes: [] }));
  assert.equal(sent, false);
});

test("a full quota says how many the server allows", async () => {
  const api = createTokensApi(async () => ({ status: 429, body: { error: "quota", quota: "api_tokens", limit: 20 } }));
  await assert.rejects(api.create({ name: "ci", scopes: ["admin"] }), /allows 20 API tokens/);
});

test("revoking names the token in the path, and a refusal is an error", async () => {
  const seen: string[] = [];
  const api = createTokensApi(async (method, path) => {
    seen.push(`${method} ${path}`);
    return seen.length === 1 ? { status: 200, body: { revoked: true, id: "a/b" } } : { status: 404, body: { error: "not found" } };
  });
  await api.revoke("a/b");
  assert.deepEqual(seen, ["DELETE /tokens/a%2Fb"]);
  await assert.rejects(api.revoke("nope"), /not found/);
});
