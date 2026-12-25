import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { readCookie } from "../src/http";
import { openValue, unexpired } from "../src/sealed";
import { vaultKeyring, loadSettings } from "../src/settings";
import { passwordMatches } from "../src/owner";
import { z } from "zod";
import fixture from "./fixture.json";
import { OWNER_ID, OWNER_PASSWORD } from "./owner";
import type { Env } from "../src/env";

const ORIGIN = "http://localhost:8787";
const STORED = env.OWNER_PASSWORD_HASH as string;

/** Rows in the owner's Durable Object. Reads the object directly, so the test sees what was written, not what a route says. */
async function userRows(): Promise<number> {
  const stub = env.USER.get(env.USER.idFromName(OWNER_ID));
  return runInDurableObject(stub, async (_instance, state) => {
    const [row] = state.storage.sql.exec("SELECT COUNT(*) AS n FROM users").toArray();
    return Number(row?.n ?? 0);
  });
}

/** Every Set-Cookie header on a response. */
function setCookies(res: Response): string[] {
  return (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
}

/** A sign-in from its own address, so the per-IP auth limit is not shared between requests. */
const fromNewAddress = () => crypto.randomUUID();

/** The web form, posted as a browser posts it. */
const webLogin = (password: string | null, origin: string | null = ORIGIN) => {
  const body = new URLSearchParams(password === null ? {} : { password });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": fromNewAddress() };
  if (origin !== null) headers.origin = origin;
  return SELF.fetch(`${ORIGIN}/auth/login`, { method: "POST", headers, body, redirect: "manual" });
};

const tokenPost = (body: unknown) =>
  SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": fromNewAddress() },
    body: JSON.stringify(body),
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

  it("has no WorkOS or browser-callback route any more", async () => {
    for (const path of ["/auth/callback", "/auth/cli"]) {
      const res = await SELF.fetch(`${ORIGIN}${path}`, { redirect: "manual" });
      expect(res.status).toBe(404);
    }
  });

  it("returns 405 for the wrong method on a sign-in route", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/token`);
    expect(res.status).toBe(405);
  });

  it("returns 500 and names the setting when the owner's password hash is missing", async () => {
    const { OWNER_PASSWORD_HASH: _omit, ...rest } = env;
    const res = await worker.fetch(new Request(`${ORIGIN}/auth/login`), rest as Env);
    const body = (await res.json()) as { error: string; request_id: string };
    expect(res.status).toBe(500);
    expect(body.error).toContain("OWNER_PASSWORD_HASH");
    expect(body.request_id).toBe(res.headers.get("x-request-id"));
  });

  it("names a VAULT_KEY_ID that is not in the keyring, and never prints key material", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/auth/login`), { ...env, VAULT_KEY_ID: "missing" } as Env);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).toContain("VAULT_KEY_ID");
    expect(text).not.toContain(fixture.key64);
  });
});

describe("the owner's password", () => {
  it("accepts the right password and refuses any other", async () => {
    expect(await passwordMatches(OWNER_PASSWORD, STORED)).toBe(true);
    expect(await passwordMatches("owner-test-passwore", STORED)).toBe(false);
    expect(await passwordMatches("", STORED)).toBe(false);
  });

  it("refuses when there is no stored hash, or the stored hash is malformed", async () => {
    expect(await passwordMatches(OWNER_PASSWORD, undefined)).toBe(false);
    expect(await passwordMatches(OWNER_PASSWORD, "pbkdf2-sha256$100000$short$short")).toBe(false);
    expect(await passwordMatches(OWNER_PASSWORD, "not a hash")).toBe(false);
  });
});

describe("web sign-in", () => {
  it("serves the password form, which posts back to /auth/login", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/login`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(html).toContain('action="/auth/login"');
    expect(html).toMatch(/<input type="password" name="password"/);
  });

  it("the right password sets a sealed, HttpOnly session cookie and sends the browser home", async () => {
    const res = await webLogin(OWNER_PASSWORD);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/`);
    expect(await userRows()).toBe(1);

    const session = setCookies(res).find((c) => c.startsWith("ab_session="));
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/SameSite=Lax/);
    const value = readCookie(new Request(ORIGIN, { headers: { cookie: session!.split(";")[0] } }), "ab_session") ?? "";
    expect(value).not.toContain(OWNER_PASSWORD);

    const keyring = vaultKeyring(loadSettings(env));
    const opened = await openValue(keyring, value, z.object({ user_id: z.string(), exp: z.number().refine(unexpired) }));
    expect(opened?.user_id).toBe(OWNER_ID);
  });

  it("a wrong password shows the form again with 401, sets no cookie and writes nothing", async () => {
    const res = await webLogin("not-the-password");
    const html = await res.text();
    expect(res.status).toBe(401);
    expect(html).toContain("The password is not right.");
    expect(setCookies(res).some((c) => c.startsWith("ab_session="))).toBe(false);
    expect(await userRows()).toBe(0);
  });

  it("a post with no password is refused as a wrong one", async () => {
    const res = await webLogin(null);
    expect(res.status).toBe(401);
    expect(await userRows()).toBe(0);
  });

  it("a post from another site is refused with 403 before the password is read", async () => {
    const res = await webLogin(OWNER_PASSWORD, "https://evil.example");
    expect(res.status).toBe(403);
    expect(setCookies(res).some((c) => c.startsWith("ab_session="))).toBe(false);
    expect(await userRows()).toBe(0);
  });
});

describe("CLI and desktop sign-in", () => {
  it("the right password returns the owner's id and a session and refresh token", async () => {
    const res = await tokenPost({ password: OWNER_PASSWORD });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user_id: string; session: string; refresh: string };
    expect(body).toMatchObject({ user_id: OWNER_ID });
    expect(body.session).toMatch(/^abs_owner\./);
    expect(body.refresh).toMatch(/^abr_owner\./);
    expect(await userRows()).toBe(1);
  });

  it("the web and the CLI reach the same owner", async () => {
    const web = await webLogin(OWNER_PASSWORD);
    expect(web.status).toBe(302);
    const cli = await tokenPost({ password: OWNER_PASSWORD });
    expect(((await cli.json()) as { user_id: string }).user_id).toBe(OWNER_ID);
    expect(await userRows()).toBe(1);
  });

  it("a wrong password is refused with 401 and writes no row", async () => {
    const res = await tokenPost({ password: "wrong" });
    const body = (await res.json()) as { error: string; request_id: string };
    expect(res.status).toBe(401);
    expect(body.error).toBe("sign-in was refused: the password is not right");
    expect(body.request_id).toBe(res.headers.get("x-request-id"));
    expect(await userRows()).toBe(0);
  });

  it("a body with no password, or with an extra field, is a 400", async () => {
    expect((await tokenPost({})).status).toBe(400);
    expect((await tokenPost({ password: OWNER_PASSWORD, code: "x" })).status).toBe(400);
  });

  it("a body that is not JSON is refused", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/token`, { method: "POST", body: "{nope" });
    expect(res.status).toBe(400);
  });
});
