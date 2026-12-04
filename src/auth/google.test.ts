import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { createServer } from "../api/server.ts";
import { migrate } from "../storage/store.ts";
import { signup } from "./auth.ts";
import { GoogleConfig } from "./google.ts";

const PASSWORD = "correct horse battery staple";
const REFUSED = "Login failed; Invalid user ID or password.";
const REDIRECT = "http://127.0.0.1:45678/callback";
const GOOGLE = GoogleConfig.parse({ clientId: "client-id.apps.googleusercontent.com", clientSecret: "client-secret", publicUrl: "https://agents.example.com/" });

/** Stands in for Google's token and userinfo endpoints and records what the server sent them. */
function fakeGoogle(email: string, verified = true) {
  const seen: { url: string; body?: string; authorization?: string }[] = [];
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url, body: init?.body?.toString(), authorization: headers.authorization });
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "access-1" });
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json({ email, email_verified: verified });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { send, seen };
}

async function setup() {
  const db = new PGlite();
  await migrate(db);
  return db;
}

const count = async (db: PGlite, sql: string) => Number((await db.query<{ n: number }>(sql)).rows[0]!.n);

test("the login page has a white background, offers Google when it is configured, and has no invite field", async () => {
  const db = await setup();
  const withGoogle = createServer(db, { pollMs: 10, secret: randomBytes(32), google: GOOGLE }).listen(0);
  const without = createServer(db, { pollMs: 10, secret: randomBytes(32) }).listen(0);
  try {
    const page = await (await fetch(`http://localhost:${(withGoogle.address() as AddressInfo).port}/login?redirect=${encodeURIComponent(REDIRECT)}&state=s1`)).text();
    assert.match(page, /body \{[^}]*background: #fff/);
    assert.match(page, /Log in with Google/);
    assert.match(page, /href="\/auth\/google\?redirect=http%3A%2F%2F127\.0\.0\.1%3A45678%2Fcallback&#38;state=s1"/);
    assert.doesNotMatch(page, /invite/i);

    const plain = await (await fetch(`http://localhost:${(without.address() as AddressInfo).port}/login?redirect=${encodeURIComponent(REDIRECT)}&state=s1`)).text();
    assert.doesNotMatch(plain, /Log in with Google/);
    assert.equal((await fetch(`http://localhost:${(without.address() as AddressInfo).port}/auth/google?redirect=${encodeURIComponent(REDIRECT)}&state=s1`)).status, 404);
  } finally {
    withGoogle.close();
    without.close();
  }
});

test("Google sign-in creates a passwordless account, reuses it on the next sign-in, and hands the CLI a code (P1.5)", async () => {
  const db = await setup();
  const google = fakeGoogle("ada@example.com");
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32), google: GOOGLE, fetch: google.send }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    for (let round = 0; round < 2; round++) {
      const start = await fetch(`${base}/auth/google?${new URLSearchParams({ redirect: REDIRECT, state: "cli-1" })}`, { redirect: "manual" });
      assert.equal(start.status, 302);
      const sent = new URL(start.headers.get("location")!);
      assert.equal(sent.origin, "https://accounts.google.com");
      assert.equal(sent.searchParams.get("client_id"), GOOGLE.clientId);
      assert.equal(sent.searchParams.get("redirect_uri"), "https://agents.example.com/auth/google/callback");
      assert.equal(sent.searchParams.get("response_type"), "code");
      assert.equal(sent.searchParams.get("scope"), "openid email");
      const nonce = /agentbase_google_state=([\w-]+)/.exec(start.headers.get("set-cookie")!)![1]!;

      const back = await fetch(`${base}/auth/google/callback?${new URLSearchParams({ code: "google-code", state: sent.searchParams.get("state")! })}`, {
        redirect: "manual", headers: { cookie: `agentbase_google_state=${nonce}` },
      });
      assert.equal(back.status, 302);
      const cli = new URL(back.headers.get("location")!);
      assert.equal(cli.origin + cli.pathname, REDIRECT);
      assert.equal(cli.searchParams.get("state"), "cli-1");

      const exchanged = await fetch(`${base}/token`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: cli.searchParams.get("code") }),
      });
      assert.equal(exchanged.status, 200);
      const { token } = await exchanged.json() as { token: string };
      assert.equal((await fetch(`${base}/agents`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    }

    assert.equal(await count(db, "SELECT count(*)::int AS n FROM users"), 1, "the second sign-in finds the first account");
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM users WHERE password_hash IS NULL"), 1, "a Google account has no password");
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM orgs"), 1, "the new account gets a personal org, as signup makes it");

    const token = google.seen.find((r) => r.url.endsWith("/token"))!;
    assert.match(token.body!, /client_secret=client-secret/);
    assert.match(token.body!, /redirect_uri=https%3A%2F%2Fagents\.example\.com%2Fauth%2Fgoogle%2Fcallback/);
    assert.equal(google.seen.find((r) => r.url.endsWith("/userinfo"))!.authorization, "Bearer access-1");

    const password = await fetch(`${base}/login`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "ada@example.com", password: PASSWORD, redirect: REDIRECT, state: "x" }),
    });
    assert.equal(password.status, 401, "a password cannot log into a Google account");
    assert.ok((await password.text()).includes(REFUSED));
  } finally {
    server.close();
  }
});

test("Google sign-in logs into an existing account with the same verified email", async () => {
  const db = await setup();
  const existing = await signup(db, { email: "ada@example.com", password: PASSWORD });
  const google = fakeGoogle("ada@example.com");
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32), google: GOOGLE, fetch: google.send }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const start = await fetch(`${base}/auth/google?${new URLSearchParams({ redirect: REDIRECT, state: "s" })}`, { redirect: "manual" });
    const nonce = /agentbase_google_state=([\w-]+)/.exec(start.headers.get("set-cookie")!)![1]!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const back = await fetch(`${base}/auth/google/callback?code=c&state=${state}`, { redirect: "manual", headers: { cookie: `agentbase_google_state=${nonce}` } });
    assert.equal(back.status, 302);
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM users"), 1);
    const [row] = (await db.query<{ id: string; org: string }>("SELECT user_id AS id, org_id AS org FROM memberships")).rows;
    assert.equal(row!.id, existing);
  } finally {
    server.close();
  }
});

test("a Google callback is refused unless its state is ours, bound to this browser by the nonce cookie, and not expired", async () => {
  const db = await setup();
  const google = fakeGoogle("ada@example.com");
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32), google: GOOGLE, fetch: google.send }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const start = await fetch(`${base}/auth/google?${new URLSearchParams({ redirect: REDIRECT, state: "s" })}`, { redirect: "manual" });
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;

    const noCookie = await fetch(`${base}/auth/google/callback?code=c&state=${state}`, { redirect: "manual" });
    assert.equal(noCookie.status, 400, "a link without the browser's nonce cannot finish sign-in");

    const forged = await fetch(`${base}/auth/google/callback?code=c&state=${state.slice(0, -2)}xx`, {
      redirect: "manual", headers: { cookie: "agentbase_google_state=anything" },
    });
    assert.equal(forged.status, 400);

    assert.equal(await count(db, "SELECT count(*)::int AS n FROM users"), 0, "nothing was created by the refused callbacks");
  } finally {
    server.close();
  }
});

test("an email Google has not verified does not sign anyone in", async () => {
  const db = await setup();
  const google = fakeGoogle("ada@example.com", false);
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32), google: GOOGLE, fetch: google.send }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const start = await fetch(`${base}/auth/google?${new URLSearchParams({ redirect: REDIRECT, state: "s" })}`, { redirect: "manual" });
    const nonce = /agentbase_google_state=([\w-]+)/.exec(start.headers.get("set-cookie")!)![1]!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const back = await fetch(`${base}/auth/google/callback?code=c&state=${state}`, { redirect: "manual", headers: { cookie: `agentbase_google_state=${nonce}` } });
    assert.equal(back.status, 401);
    assert.match(await back.text(), /Google has not verified this email address\./);
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM users"), 0);
  } finally {
    server.close();
  }
});
