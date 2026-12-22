// The owner's sign-in (owner.ts, auth.ts): the form, the one-time code, the token exchange, the lock and the settings it needs.
// Each test is one rule. The CLI and desktop app run the same flow, so these tests cover their sign-in too.
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { expiresIn, randomToken, sealValue } from "../src/sealed";
import { loadSettings, vaultKeyring } from "../src/settings";
import type { Env } from "../src/env";
import { ORIGIN, OWNER_ID, OWNER_LOGIN, OWNER_PASSWORD, REDIRECT, VERIFIER, fresh, signInOwner } from "./owner";

const STATE = "state-1";
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

/** The form a client's browser posts. Each field can be overridden. */
function loginForm(over: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    username: OWNER_LOGIN,
    password: OWNER_PASSWORD,
    redirect_uri: REDIRECT,
    code_challenge: challengeOf(VERIFIER),
    code_challenge_method: "S256",
    state: STATE,
    ...over,
  });
}

const submit = (body: URLSearchParams) =>
  SELF.fetch(`${ORIGIN}/auth/cli`, { method: "POST", body, redirect: "manual", headers: fresh() });

const exchange = (body: Record<string, unknown>) =>
  SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", ...fresh() },
    body: JSON.stringify(body),
  });

/** The one-time code a successful form sends the browser back with. */
async function codeFor(over: Record<string, string> = {}): Promise<string> {
  const res = await submit(loginForm(over));
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";
}

const cliBody = (code: string, over: Record<string, string> = {}) => ({
  code,
  code_verifier: VERIFIER,
  redirect_uri: REDIRECT,
  ...over,
});

/** The owner's stored login row, read from the object so the test sees what was written. */
function ownerRow() {
  return runInDurableObject(env.USER.get(env.USER.idFromName(OWNER_ID)), (_instance, state) => {
    const rows = state.storage.sql.exec("SELECT user_id, email FROM account").toArray();
    return rows[0] ?? null;
  });
}

describe("the sign-in form (GET /auth/cli)", () => {
  it("shows the form with the client's request in hidden fields, and never the password", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/cli?${loginForm({ password: "" })}`, { headers: fresh() });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(html).toContain(`name="redirect_uri" value="${REDIRECT}"`);
    expect(html).toContain('type="password"');
    expect(html).not.toContain(OWNER_PASSWORD);
  });

  it("refuses a redirect to a non-loopback host, so no form is shown for it", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/cli?${loginForm({ redirect_uri: "http://192.0.2.1/callback" })}`, { headers: fresh() });
    expect(res.status).toBe(400);
  });

  it("escapes a state that tries to break out of the form", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/cli?${loginForm({ state: `"><script>alert(1)</script>` })}`, { headers: fresh() });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("&#34;&#62;&#60;script");
  });

  it("accepts the loopback forms and the desktop app's link, and refuses any other scheme", async () => {
    for (const redirect of ["http://127.0.0.1:1/cb", "http://[::1]:1/cb", "agentbase://auth/callback"]) {
      const res = await SELF.fetch(`${ORIGIN}/auth/cli?${loginForm({ redirect_uri: redirect })}`, { headers: fresh() });
      expect(res.status, redirect).toBe(200);
    }
    const https = await SELF.fetch(`${ORIGIN}/auth/cli?${loginForm({ redirect_uri: "https://evil.example/cb" })}`, { headers: fresh() });
    expect(https.status).toBe(400);
  });

  it("the old web sign-in routes are gone", async () => {
    expect((await SELF.fetch(`${ORIGIN}/auth/login`, { headers: fresh() })).status).toBe(404);
    expect((await SELF.fetch(`${ORIGIN}/auth/callback?code=x&state=y`, { headers: fresh() })).status).toBe(404);
  });
});

describe("signing in as the owner (POST /auth/cli)", () => {
  it("the right login and password send the browser back to the client with a code and its state", async () => {
    const res = await submit(loginForm());
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get("state")).toBe(STATE);
    expect(location.searchParams.get("code")?.length).toBeGreaterThan(20);
  });

  it("a desktop sign-in returns through the app's link with its code", async () => {
    const res = await submit(loginForm({ redirect_uri: "agentbase://auth/callback" }));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^agentbase:\/\/auth\/callback\?code=/);
  });

  it("a wrong password shows the form again with 401, and sends no code", async () => {
    const res = await submit(loginForm({ password: "not the password at all" }));
    const html = await res.text();
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
    expect(html).toContain("not right");
    expect(html).not.toContain("not the password at all");
  });

  it("a wrong login is refused the same way as a wrong password", async () => {
    const res = await submit(loginForm({ username: "someone-else" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("location")).toBeNull();
  });

  it("a form without a password is a 400, and names no value", async () => {
    const body = loginForm();
    body.delete("password");
    const res = await submit(body);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(OWNER_LOGIN);
  });

  it("a form whose PKCE challenge is not S256 is refused before the password is checked", async () => {
    const res = await submit(loginForm({ code_challenge_method: "plain" }));
    expect(res.status).toBe(400);
  });
});

describe("the token exchange (POST /auth/token)", () => {
  it("the code and the verifier give the owner's session and refresh token, and store the login", async () => {
    const res = await exchange(cliBody(await codeFor()));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user_id: string; session: string; refresh: string };
    expect(body.user_id).toBe(OWNER_ID);
    expect(body.session.startsWith(`abs_${OWNER_ID}.`)).toBe(true);
    expect(body.refresh.startsWith(`abr_${OWNER_ID}.`)).toBe(true);
    expect(await ownerRow()).toEqual({ user_id: OWNER_ID, email: OWNER_LOGIN });
  });

  it("a code is spent once: the second exchange is refused", async () => {
    const code = await codeFor();
    expect((await exchange(cliBody(code))).status).toBe(200);
    const again = await exchange(cliBody(code));
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toContain("used already");
  });

  it("a wrong verifier is refused, and the code still works with the right one", async () => {
    const code = await codeFor();
    const wrong = await exchange(cliBody(code, { code_verifier: "w".repeat(43) }));
    expect(wrong.status).toBe(400);
    expect((await exchange(cliBody(code))).status).toBe(200);
  });

  it("a code exchanged for a different redirect is refused", async () => {
    const code = await codeFor();
    const res = await exchange(cliBody(code, { redirect_uri: "http://127.0.0.1:9999/other" }));
    expect(res.status).toBe(400);
  });

  it("a changed code is refused", async () => {
    const code = await codeFor();
    const res = await exchange(cliBody(`${code.slice(0, -2)}AA`));
    expect(res.status).toBe(400);
  });

  it("an expired code is refused", async () => {
    const keyring = vaultKeyring(loadSettings(env));
    const expired = sealValue(keyring, {
      id: randomToken(16),
      challenge: challengeOf(VERIFIER),
      redirect_uri: REDIRECT,
      exp: expiresIn(-5),
    });
    const res = await exchange(cliBody(expired));
    expect(res.status).toBe(400);
  });

  it("a body that is not JSON is refused", async () => {
    const res = await SELF.fetch(`${ORIGIN}/auth/token`, { method: "POST", body: "{nope", headers: fresh() });
    expect(res.status).toBe(400);
  });
});

describe("the sign-in lock", () => {
  it("ten wrong passwords in a row lock sign-in, even for the right password, until the lock ends", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await submit(loginForm({ password: `wrong-${i}-password` }))).status).toBe(401);
    }
    const locked = await submit(loginForm());
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await locked.text()).toContain("Too many failed sign-ins");

    // The lock ends with time. The test moves its end into the past rather than waiting fifteen minutes.
    await runInDurableObject(env.USER.get(env.USER.idFromName(OWNER_ID)), (_instance, state) => {
      state.storage.sql.exec("UPDATE login_lock SET locked_until = 0");
    });
    expect((await submit(loginForm())).status).toBe(302);
  });

  it("a right password clears the count, so nine wrong ones after it do not lock", async () => {
    for (let i = 0; i < 9; i++) expect((await submit(loginForm({ password: `wrong-${i}-password` }))).status).toBe(401);
    expect((await submit(loginForm())).status).toBe(302);
    for (let i = 0; i < 9; i++) expect((await submit(loginForm({ password: `again-${i}-password` }))).status).toBe(401);
  });

  it("a locked attempt is refused before the password is checked, and is not counted", async () => {
    await runInDurableObject(env.USER.get(env.USER.idFromName(OWNER_ID)), (_instance, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO login_lock (id, failures, locked_until) VALUES (1, 0, ?)", Date.now() + 60_000);
    });
    const res = await submit(loginForm({ password: "wrong-while-locked" }));
    expect(res.status).toBe(429);
    const failures = await runInDurableObject(env.USER.get(env.USER.idFromName(OWNER_ID)), (_instance, state) =>
      Number(state.storage.sql.exec("SELECT failures FROM login_lock").toArray()[0]?.failures ?? 0),
    );
    expect(failures).toBe(0);
  });
});

describe("the owner's settings", () => {
  it("a missing owner password is a 500 that names it, and never prints the login or password", async () => {
    const { OWNER_PASSWORD: _omit, ...rest } = env;
    const res = await worker.fetch(new Request(`${ORIGIN}/auth/cli?${loginForm()}`), rest as Env);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).toContain("OWNER_PASSWORD");
    expect(text).not.toContain(OWNER_LOGIN);
  });

  it("a signed-in owner can be signed in again: a second family of tokens, the same user", async () => {
    const first = await signInOwner();
    const second = await signInOwner();
    expect(second.user_id).toBe(first.user_id);
    expect(second.session).not.toBe(first.session);
  });
});
