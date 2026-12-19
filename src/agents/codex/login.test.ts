import { test } from "node:test";
import assert from "node:assert/strict";
import { LoginExpired, expiresAt, refreshDue, refreshLogin } from "./login.ts";

/** An access token with the given expiry, as Codex's JWTs carry it (the signature is not checked here). */
const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
const DAY = 24 * 60 * 60_000;
const login = (exp: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: { id_token: "id-old", access_token: jwt(exp), refresh_token: "refresh-old", account_id: "acct" },
    last_refresh: "2026-01-01T00:00:00.000Z",
    ...extra,
  });

/** A fetch that answers once with `status` and `body`, and records the request it was sent. */
function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetcher, calls };
}

test("expiresAt reads the access token's exp; an API key login has none", () => {
  const at = Date.UTC(2030, 0, 1);
  assert.equal(expiresAt(login(at / 1000)), at);
  assert.equal(expiresAt(JSON.stringify({ OPENAI_API_KEY: "sk-test" })), null);
});

test("refreshDue: only inside the margin before the access token runs out", () => {
  const now = Date.UTC(2030, 0, 1);
  const margin = 2 * DAY;
  assert.equal(refreshDue(login(now / 1000 + 10 * DAY), now, margin), false);
  assert.equal(refreshDue(login(now / 1000 + margin / 1000 - 60), now, margin), true);
  assert.equal(refreshDue(login(now / 1000 - DAY), now, margin), true, "an expired token is due");
  assert.equal(refreshDue(JSON.stringify({ OPENAI_API_KEY: "sk-test" }), now, margin), false, "an API key is never refreshed");
});

test("refreshLogin trades the refresh token and keeps the file's shape", async () => {
  const now = new Date("2030-01-02T03:04:05.000Z");
  const { fetcher, calls } = fakeFetch(200, { access_token: jwt(Date.UTC(2030, 1, 1) / 1000), refresh_token: "refresh-new" });
  const fresh = JSON.parse(await refreshLogin(login(0), fetcher, now));
  assert.equal(calls[0]?.url, "https://auth.openai.com/oauth/token");
  assert.equal(calls[0]?.body.grant_type, "refresh_token");
  assert.equal(calls[0]?.body.refresh_token, "refresh-old");
  assert.equal(fresh.tokens.refresh_token, "refresh-new", "OpenAI rotates the refresh token");
  assert.equal(fresh.tokens.id_token, "id-old", "an id token OpenAI leaves out keeps its stored value");
  assert.equal(fresh.tokens.account_id, "acct");
  assert.equal(fresh.last_refresh, now.toISOString());
  assert.equal(fresh.OPENAI_API_KEY, null);
});

test("refreshLogin: a refused refresh token is LoginExpired; a server error is not", async () => {
  for (const [status, body] of [
    [401, {}],
    [400, { error: "invalid_grant" }],
    [400, { error: { code: "refresh_token_reused" } }],
  ] as const) {
    await assert.rejects(refreshLogin(login(0), fakeFetch(status, body).fetcher), LoginExpired);
  }
  const transient = await refreshLogin(login(0), fakeFetch(503, {}).fetcher).catch((err: unknown) => err);
  assert.ok(transient instanceof Error && !(transient instanceof LoginExpired), "a 503 leaves the stored login to be tried again");
});
