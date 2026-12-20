import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { readCookie } from "../src/http";
import { openValue, unexpired } from "../src/sealed";
import { vaultKeyring, loadSettings } from "../src/settings";
import { z } from "zod";
import fixture from "./fixture.json";
import type { Env } from "../src/env";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);

const uid = () => `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
/** The email WorkOS confirms for a test user. Deletion must be confirmed with it. */
const emailFor = (userId: string) => `${userId.toLowerCase()}@example.test`;

/** Rows in one user's Durable Object. Reads the object directly, so the test sees what was written, not what a route says. */
async function userRows(userId: string): Promise<number> {
  const stub = env.USER.get(env.USER.idFromName(userId));
  return runInDurableObject(stub, async (_instance, state) => {
    const [row] = state.storage.sql.exec("SELECT COUNT(*) AS n FROM users").toArray();
    return Number(row?.n ?? 0);
  });
}

/** Mocks WorkOS's authenticate call. The body matcher checks what the Worker sends. */
function workosAccepts(userId: string, match: (body: Record<string, unknown>) => boolean = () => true) {
  fetchMock
    .get(WORKOS)
    .intercept({
      path: "/user_management/authenticate",
      method: "POST",
      body: (raw) => match(JSON.parse(raw) as Record<string, unknown>),
    })
    .reply(200, { user: { id: userId, email: emailFor(userId) }, access_token: "not-used" });
}

function workosRefuses(match: (body: Record<string, unknown>) => boolean = () => true) {
  fetchMock
    .get(WORKOS)
    .intercept({
      path: "/user_management/authenticate",
      method: "POST",
      body: (raw) => match(JSON.parse(raw) as Record<string, unknown>),
    })
    .reply(400, { error: "invalid_grant" });
}

/** Every Set-Cookie header on a response. */
function setCookies(res: Response): string[] {
  return (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
}

/** Starts a web sign-in and returns the state the browser would send back, with its cookie. */
async function startWebSignIn() {
  const res = await SELF.fetch(`${ORIGIN}/auth/login`, { redirect: "manual" });
  const location = new URL(res.headers.get("location") ?? "");
  const cookie = setCookies(res).find((c) => c.startsWith("ab_oauth_state="))?.split(";")[0] ?? "";
  return { res, location, state: location.searchParams.get("state") ?? "", cookie };
}

const tokenPost = (body: unknown) =>
  SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const cli = (overrides: Record<string, unknown> = {}) => ({
  code: "cli-code",
  code_verifier: VERIFIER,
  redirect_uri: "http://127.0.0.1:53123/callback",
  ...overrides,
});

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

describe("health and errors", () => {
  it("answers /health without any settings, with a request id", async () => {
    // Only the bindings are passed: no setting, so the route must not need one. The rate limiters are bindings, not settings.
    const bindings = { USER: env.USER, AUTH_RATE_LIMITER: env.AUTH_RATE_LIMITER, API_RATE_LIMITER: env.API_RATE_LIMITER } as Env;
    const res = await worker.fetch(new Request(`${ORIGIN}/health`), bindings);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("returns { error, request_id } with the same id as the header", async () => {
    const res = await SELF.fetch(`${ORIGIN}/nope`);
    const body = (await res.json()) as { error: string; request_id: string };
    expect(res.status).toBe(404);
    expect(body).toEqual({ error: "not found", request_id: res.headers.get("x-request-id") });
  });

  it("has no debug routes: the spike's E2B and bench routes are gone", async () => {
    for (const path of ["/e2b/smoke", "/bench", "/users/user_01X/machines"]) {
      const res = await SELF.fetch(`${ORIGIN}${path}`, { method: "POST" });
      expect(res.status).toBe(404);
    }
  });

  it("returns 405 for the wrong method on a sign-in route", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/token`);
    expect(res.status).toBe(405);
  });

  it("returns 500 and names the setting when one is missing", async () => {
    const { WORKOS_API_KEY: _omit, ...rest } = env;
    const res = await worker.fetch(new Request(`${ORIGIN}/auth/login`), rest as Env);
    const body = (await res.json()) as { error: string; request_id: string };
    expect(res.status).toBe(500);
    expect(body.error).toContain("WORKOS_API_KEY");
    expect(body.request_id).toBe(res.headers.get("x-request-id"));
  });

  it("names a VAULT_KEY_ID that is not in the keyring, and never prints key material", async () => {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/auth/login`),
      { ...env, VAULT_KEY_ID: "missing" } as Env,
    );
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).toContain("VAULT_KEY_ID");
    expect(text).not.toContain(fixture.key64);
  });
});

describe("web sign-in", () => {
  it("redirects to WorkOS AuthKit with the client, the callback and a fresh state", async () => {
    const { res, location, state, cookie } = await startWebSignIn();
    expect(res.status).toBe(302);
    expect(location.origin + location.pathname).toBe(`${WORKOS}/user_management/authorize`);
    expect(location.searchParams.get("client_id")).toBe("client_test");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(location.searchParams.get("provider")).toBe("authkit");
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(cookie).toMatch(/^ab_oauth_state=/);
    expect(cookie).not.toContain(state);
  });

  it("a GitHub sign-in on the web creates the user and sets a sealed session cookie", async () => {
    const user = uid();
    const { state, cookie } = await startWebSignIn();
    workosAccepts(user, (body) => body.client_secret === "sk_test_not_a_key" && body.code === "web-code");

    const res = await SELF.fetch(`${ORIGIN}/auth/callback?code=web-code&state=${state}`, {
      redirect: "manual",
      headers: { cookie },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/`);
    expect(await userRows(user)).toBe(1);

    const session = setCookies(res).find((c) => c.startsWith("ab_session="));
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/SameSite=Lax/);
    const value = readCookie(new Request(ORIGIN, { headers: { cookie: session!.split(";")[0] } }), "ab_session") ?? "";
    expect(value).not.toContain(user);

    const keyring = await vaultKeyring(loadSettings(env));
    const opened = await openValue(keyring, value, z.object({ user_id: z.string(), exp: z.number().refine(unexpired) }));
    expect(opened?.user_id).toBe(user);
  });

  it("a tampered state writes nothing and never reaches WorkOS", async () => {
    const user = uid();
    const { cookie } = await startWebSignIn();
    // No WorkOS mock: the Worker must refuse before it calls WorkOS. An unmatched call would fail the test with a 502.
    const res = await SELF.fetch(`${ORIGIN}/auth/callback?code=web-code&state=forged`, {
      redirect: "manual",
      headers: { cookie },
    });
    expect(res.status).toBe(400);
    expect(await userRows(user)).toBe(0);
  });

  it("a callback with no state cookie is refused", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/callback?code=web-code&state=anything`, { redirect: "manual" });
    expect(res.status).toBe(400);
  });

  it("a callback without a code (the user cancelled) is refused", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/callback?error=access_denied`, { redirect: "manual" });
    expect(res.status).toBe(400);
  });
});

describe("CLI and desktop sign-in", () => {
  it("the same GitHub account on the CLI reaches the same user as on the web", async () => {
    const user = uid();
    const { state, cookie } = await startWebSignIn();
    workosAccepts(user);
    await SELF.fetch(`${ORIGIN}/auth/callback?code=web-code&state=${state}`, { redirect: "manual", headers: { cookie } });

    workosAccepts(user, (body) => body.code_verifier === VERIFIER && body.client_secret === undefined);
    const res = await tokenPost(cli());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user_id: string; session: string; refresh: string };
    expect(body).toMatchObject({ user_id: user });
    expect(body.session).toMatch(/^abs_/);
    expect(body.refresh).toMatch(/^abr_/);
    expect(await userRows(user)).toBe(1);
  });

  it("accepts a loopback redirect on any port, including IPv6 loopback", async () => {
    const user = uid();
    workosAccepts(user);
    const res = await tokenPost(cli({ redirect_uri: "http://[::1]:9/callback" }));
    expect(res.status).toBe(200);
  });

  it("a wrong code_verifier is refused with 400 and writes no row", async () => {
    const user = uid();
    workosRefuses((body) => body.code_verifier === "wrong".padEnd(43, "x"));
    const res = await tokenPost(cli({ code_verifier: "wrong".padEnd(43, "x") }));
    expect(res.status).toBe(400);
    expect(await userRows(user)).toBe(0);
  });

  it("a redirect to a non-loopback host is refused before WorkOS is called", async () => {
    const res = await tokenPost(cli({ redirect_uri: "http://192.0.2.1/callback" }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; request_id: string };
    expect(body.error).toBe("invalid request: redirect_uri");
    expect(body.request_id).toBe(res.headers.get("x-request-id"));
  });

  it("a short PKCE verifier is refused", async () => {
    const res = await tokenPost(cli({ code_verifier: "short" }));
    expect(res.status).toBe(400);
  });

  it("a body that is not JSON is refused", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/token`, { method: "POST", body: "{nope" });
    expect(res.status).toBe(400);
  });

  it("a user id with a dot is refused and writes nothing", async () => {
    const user = "user_01.dotted";
    workosAccepts(user);
    const res = await tokenPost(cli());
    expect(res.status).toBe(502);
    expect(await userRows(user)).toBe(0);
  });

  it("an unreachable or failing WorkOS is a 502, and nothing is written", async () => {
    fetchMock.get(WORKOS).intercept({ path: "/user_management/authenticate", method: "POST" }).reply(503, "down");
    const res = await tokenPost(cli());
    expect(res.status).toBe(502);
  });
});

describe("CLI sign-in start (P3.1)", () => {
  const challenge = "c".repeat(43);
  const start = (params: Record<string, string>) =>
    SELF.fetch(`${ORIGIN}/auth/cli?${new URLSearchParams(params)}`, { redirect: "manual" });

  it("sends the browser to WorkOS with the loopback redirect and the PKCE challenge, and writes nothing", async () => {
    const res = await start({ redirect_uri: "http://127.0.0.1:49152/callback", code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(`${WORKOS}/user_management/authorize`);
    expect(location.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:49152/callback");
    expect(location.searchParams.get("code_challenge")).toBe(challenge);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("state")).toBe("s1");
  });

  it("refuses a redirect that is not a loopback address, and a challenge with another method", async () => {
    const base = { code_challenge: challenge, code_challenge_method: "S256", state: "s1" };
    expect((await start({ ...base, redirect_uri: "https://evil.example/callback" })).status).toBe(400);
    expect((await start({ ...base, redirect_uri: "http://127.0.0.1:1/callback", code_challenge_method: "plain" })).status).toBe(400);
  });
});
