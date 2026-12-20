// Phase 1.2: session, refresh and API tokens, scopes, reuse detection. Each test is one line of the phase's "Done when".
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const PAST = "2000-01-01T00:00:00.000Z";

const uid = () => `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
const emailFor = (userId: string) => `${userId.toLowerCase()}@example.test`;

interface SignedIn {
  user_id: string;
  session: string;
  refresh: string;
  session_expires_at: string;
}

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

/** Signs a user in on the CLI path. WorkOS is mocked to confirm the given user id. */
async function signIn(user = uid()): Promise<SignedIn> {
  fetchMock
    .get(WORKOS)
    .intercept({ path: "/user_management/authenticate", method: "POST" })
    .reply(200, { user: { id: user, email: emailFor(user) }, access_token: "not-used" });
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SignedIn;
}

function call(method: string, path: string, token?: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** Creates an API token with the given session. Returns the response body, which holds the abk_ once. */
async function apiToken(session: string, scopes: string[], expiresInDays?: number) {
  const res = await call("POST", "/tokens", session, { name: "agent", scopes, expires_in_days: expiresInDays });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; token: string; expires_at: string | null };
}

/** Moves matching token rows into the past, inside the user's own Durable Object. */
async function backdate(user: string, where: string, bindings: string[] = []): Promise<void> {
  const stub = env.USER.get(env.USER.idFromName(user));
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`UPDATE tokens SET expires_at = ? WHERE ${where}`, PAST, ...bindings);
  });
}

/** Seeds a machine row into one user's Durable Object. */
async function seedMachine(user: string, id: string): Promise<void> {
  const stub = env.USER.get(env.USER.idFromName(user));
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO users (id) VALUES (?) ON CONFLICT DO NOTHING", user);
    state.storage.sql.exec(
      "INSERT INTO machines (id, user_id, name, provider, timeout_minutes) VALUES (?, ?, 'box', 'e2b', 60)",
      id,
      user,
    );
  });
}

/** The status and error of a rejected call. The request id differs per call, so it is left out of the comparison. */
async function rejection(res: Response): Promise<{ status: number; body: Record<string, unknown> }> {
  const { request_id: _id, ...body } = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

describe("sign-in issues a token family", () => {
  it("a sign-in returns a session token (abs_) and a refresh token (abr_) for that user", async () => {
    const user = uid();
    const signed = await signIn(user);
    expect(signed.session).toMatch(new RegExp(`^abs_${user}\\.[A-Za-z0-9_-]{43}$`));
    expect(signed.refresh).toMatch(new RegExp(`^abr_${user}\\.[A-Za-z0-9_-]{43}$`));
  });

  it("the tokens table holds no plaintext token: only SHA-256 hashes", async () => {
    const signed = await signIn();
    const stub = env.USER.get(env.USER.idFromName(signed.user_id));
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT * FROM tokens").toArray(),
    );
    expect(stored.length).toBe(2);
    const everything = JSON.stringify(stored);
    expect(everything).not.toContain(signed.session);
    expect(everything).not.toContain(signed.refresh);
    expect(stored.every((row) => /^[0-9a-f]{64}$/.test(String(row.hash)))).toBe(true);
  });
});

describe("session and refresh tokens", () => {
  it("a session token works for an hour, then returns 401", async () => {
    const signed = await signIn();
    expect((await call("GET", "/machines", signed.session)).status).toBe(200);

    await backdate(signed.user_id, "kind = 'session'");
    const expired = await call("GET", "/machines", signed.session);
    expect(expired.status).toBe(401);
  });

  it("a refresh returns a new pair, and the new session works", async () => {
    const signed = await signIn();
    const res = await call("POST", "/auth/refresh", signed.refresh);
    expect(res.status).toBe(200);
    const pair = (await res.json()) as { session: string; refresh: string };
    expect(pair.session).toMatch(/^abs_/);
    expect(pair.refresh).toMatch(/^abr_/);
    expect((await call("GET", "/machines", pair.session)).status).toBe(200);
  });

  it("replaying a rotated refresh token makes the newest session and refresh token 401 too", async () => {
    const signed = await signIn();
    const rotated = (await (await call("POST", "/auth/refresh", signed.refresh)).json()) as {
      session: string;
      refresh: string;
    };

    // The first refresh token was spent by the rotation above. Replaying it is a theft signal.
    expect((await call("POST", "/auth/refresh", signed.refresh)).status).toBe(401);

    expect((await call("GET", "/machines", rotated.session)).status).toBe(401);
    expect((await call("POST", "/auth/refresh", rotated.refresh)).status).toBe(401);
  });

  it("a refresh token is refused on every route but /auth/refresh, and a session on /auth/refresh", async () => {
    const signed = await signIn();
    expect((await call("GET", "/machines", signed.refresh)).status).toBe(401);
    expect((await call("POST", "/auth/refresh", signed.session)).status).toBe(401);
  });
});

describe("API tokens and scopes", () => {
  it("an abk_ with another user's id and this user's secret returns 401", async () => {
    const alice = await signIn();
    const bob = await signIn();
    const aliceToken = await apiToken(alice.session, ["machines:read"]);
    const secret = aliceToken.token.split(".")[1];
    const forged = `abk_${bob.user_id}.${secret}`;

    expect((await call("GET", "/machines", forged)).status).toBe(401);
  });

  it("a machines:read token lists machines and gets 403 on POST /machines", async () => {
    const signed = await signIn();
    const reader = await apiToken(signed.session, ["machines:read"]);

    expect((await call("GET", "/machines", reader.token)).status).toBe(200);

    const denied = await call("POST", "/machines", reader.token, { name: "box" });
    expect(denied.status).toBe(403);
    const body = (await denied.json()) as { error: string; scope: string; request_id: string };
    expect(body).toEqual({ error: "missing scope", scope: "machines:write", request_id: expect.any(String) });
  });

  it("another user's session token on this user's machine id returns 404", async () => {
    const alice = await signIn();
    const bob = await signIn();
    await seedMachine(bob.user_id, "machine-of-bob");

    expect((await call("GET", "/machines/machine-of-bob", bob.session)).status).toBe(200);
    expect((await call("GET", "/machines/machine-of-bob", alice.session)).status).toBe(404);
  });

  it("an API token cannot hold a scope its creator lacks", async () => {
    const signed = await signIn();
    const adminOnly = await apiToken(signed.session, ["admin"]);

    const res = await call("POST", "/tokens", adminOnly.token, { name: "wider", scopes: ["machines:write"] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "cannot grant a scope you do not hold", scope: "machines:write" });
  });

  it("a read-only token cannot manage tokens at all", async () => {
    const signed = await signIn();
    const reader = await apiToken(signed.session, ["machines:read"]);
    const res = await call("GET", "/tokens", reader.token);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "missing scope", scope: "admin" });
  });

  it("an API token with no expiry has expires_at null, and one with a day has an expiry", async () => {
    const signed = await signIn();
    expect((await apiToken(signed.session, ["machines:read"])).expires_at).toBeNull();
    expect((await apiToken(signed.session, ["machines:read"], 1)).expires_at).not.toBeNull();
  });

  it("refuses an expiry longer than a year", async () => {
    const signed = await signIn();
    const res = await call("POST", "/tokens", signed.session, { name: "long", scopes: ["machines:read"], expires_in_days: 400 });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid request: expires_in_days" });
  });

  it("lists tokens without ever showing a hash or the token itself", async () => {
    const signed = await signIn();
    const made = await apiToken(signed.session, ["machines:read"]);
    const res = await call("GET", "/tokens", signed.session);
    const text = await res.text();
    expect(text).not.toContain("hash");
    expect(text).not.toContain(made.token);
    expect(text).toContain(made.id);
  });

  it("a revoked token returns the same 401 as a wrong, an expired or an unknown one", async () => {
    const signed = await signIn();
    const revoked = await apiToken(signed.session, ["machines:read"]);
    const expiring = await apiToken(signed.session, ["machines:read"], 1);
    expect((await call("DELETE", `/tokens/${revoked.id}`, signed.session)).status).toBe(200);
    await backdate(signed.user_id, "id = ?", [expiring.id]);

    const wrong = `abk_${signed.user_id}.${"A".repeat(43)}`;
    const results = [
      await rejection(await call("GET", "/machines", revoked.token)),
      await rejection(await call("GET", "/machines", expiring.token)),
      await rejection(await call("GET", "/machines", wrong)),
      await rejection(await call("GET", "/machines")),
    ];
    for (const result of results) {
      expect(result).toEqual({ status: 401, body: { error: "unauthorized" } });
    }
  });

  it("revoking an unknown token id is a 404", async () => {
    const signed = await signIn();
    expect((await call("DELETE", "/tokens/no-such-token", signed.session)).status).toBe(404);
  });
});

describe("API token quota (P6.2)", () => {
  it("the 21st live API token is a 429 that names the quota, and revoking one lets the next one through", async () => {
    const { session } = await signIn();
    const made: string[] = [];
    for (let i = 0; i < 20; i++) made.push((await apiToken(session, ["machines:read"])).id);

    const refused = await call("POST", "/tokens", session, { name: "agent", scopes: ["machines:read"] });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "quota", quota: "api_tokens", limit: 20 });

    expect((await call("DELETE", `/tokens/${made[0]}`, session)).status).toBe(200);
    expect((await call("POST", "/tokens", session, { name: "agent", scopes: ["machines:read"] })).status).toBe(201);
  });
});
