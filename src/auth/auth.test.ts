import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { createServer } from "../api/server.ts";
import { authenticate, createKey, migrate } from "../storage/store.ts";
import { z } from "zod";
import { AuthError, exchangeCode, issueCode, login, logout, signup } from "./auth.ts";

const PASSWORD = "correct horse battery staple";
const WRONG = "wrong horse battery staple";
const REFUSED = "Login failed; Invalid user ID or password.";
const ADDRESS = "203.0.113.7";

async function setup() {
  const db = new PGlite();
  await migrate(db);
  return db;
}

const rejectsWith = (promise: Promise<unknown>, message: string) =>
  assert.rejects(promise, (err: unknown) => err instanceof AuthError && err.message === message);

test("signup makes a user and an org they own, named after the email, with the password kept only as an Argon2id hash (D1-D3)", async () => {
  const db = await setup();
  const userId = await signup(db, { email: "  Ada@Example.com ", password: PASSWORD });

  const [row] = (await db.query("SELECT u.id, u.email, u.password_hash, o.name, m.role FROM users u JOIN memberships m ON m.user_id = u.id JOIN orgs o ON o.id = m.org_id")).rows as any[];
  assert.equal(row.id, userId);
  assert.equal(row.email, "ada@example.com");
  assert.equal(row.name, "ada@example.com");
  assert.equal(row.role, "owner", "the person owns the org signup made (P9.1 D1)");
  assert.match(row.password_hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.ok(!JSON.stringify((await db.query("SELECT * FROM users")).rows).includes(PASSWORD));
});

test("signup refuses a used email with a generic error, and a password outside 1 to 128 characters (D1, D3)", async () => {
  const db = await setup();
  await signup(db, { email: "ada@example.com", password: PASSWORD });
  await rejectsWith(signup(db, { email: "ADA@example.com", password: PASSWORD }), "could not create the account");
  await assert.rejects(signup(db, { email: "new@example.com", password: "" }), z.ZodError);
  await assert.rejects(signup(db, { email: "new@example.com", password: "x".repeat(129) }), z.ZodError);
});

test("a wrong password, an unknown email and a locked account all get the same refusal (D7)", async () => {
  const db = await setup();
  const userId = await signup(db, { email: "ada@example.com", password: PASSWORD });
  assert.equal(await login(db, { email: "ada@example.com", password: PASSWORD }, ADDRESS), userId);

  await rejectsWith(login(db, { email: "ada@example.com", password: WRONG }, ADDRESS), REFUSED);
  await rejectsWith(login(db, { email: "nobody@example.com", password: PASSWORD }, ADDRESS), REFUSED);

  for (let i = 0; i < 10; i++) await rejectsWith(login(db, { email: "ada@example.com", password: WRONG }, ADDRESS), REFUSED);
  await rejectsWith(login(db, { email: "ada@example.com", password: PASSWORD }, ADDRESS), REFUSED);
  // The lock is on the account, so a new address does not get around it.
  await rejectsWith(login(db, { email: "ada@example.com", password: PASSWORD }, "198.51.100.1"), REFUSED);
});

test("an address that keeps failing is locked for every account, and the lock ends with its window (D7)", async () => {
  const db = await setup();
  await signup(db, { email: "ada@example.com", password: PASSWORD });
  await signup(db, { email: "bob@example.com", password: PASSWORD });
  for (let i = 0; i < 10; i++) await rejectsWith(login(db, { email: "ada@example.com", password: WRONG }, ADDRESS), REFUSED);
  await rejectsWith(login(db, { email: "bob@example.com", password: PASSWORD }, ADDRESS), REFUSED);

  await db.query("UPDATE login_throttle SET locked_until = now() - interval '1 second'");
  assert.ok(await login(db, { email: "bob@example.com", password: PASSWORD }, ADDRESS));
});

test("a login code works once and expires; the token it becomes is stored only as a hash and fails once logged out (D4, D5)", async () => {
  const db = await setup();
  const userId = await signup(db, { email: "ada@example.com", password: PASSWORD });
  const [orgRow] = (await db.query("SELECT org_id FROM memberships")).rows as { org_id: string }[];

  const code = await issueCode(db, userId);
  const token = await exchangeCode(db, code);
  await rejectsWith(exchangeCode(db, code), "the login code is invalid or has expired");
  assert.equal(await authenticate(db, token), orgRow!.org_id);
  assert.equal(await authenticate(db, code), null, "a login code is not a credential");

  const stored = JSON.stringify((await db.query("SELECT * FROM tokens")).rows);
  assert.ok(!stored.includes(token) && !stored.includes(code), "neither value is stored in the clear");

  await logout(db, token);
  assert.equal(await authenticate(db, token), null);

  const late = await issueCode(db, userId);
  await db.query("UPDATE tokens SET expires_at = now() - interval '1 second' WHERE kind = 'code' AND revoked_at IS NULL");
  await rejectsWith(exchangeCode(db, late), "the login code is invalid or has expired");
});

test("a CLI token that has expired stops working, and logout leaves org API keys alone (D4, D6)", async () => {
  const db = await setup();
  const userId = await signup(db, { email: "ada@example.com", password: PASSWORD });
  const token = await exchangeCode(db, await issueCode(db, userId));
  await db.query("UPDATE tokens SET expires_at = now() - interval '1 second' WHERE kind = 'cli'");
  assert.equal(await authenticate(db, token), null);

  const [org] = (await db.query("SELECT id FROM orgs")).rows as { id: string }[];
  const { key } = await createKey(db, org!.id, null);
  await logout(db, key);
  assert.equal(await authenticate(db, key), org!.id);
});

test("the browser handoff: the form signs the person up and returns a code to the CLI's localhost callback, which becomes a token (D5)", async () => {
  const db = await setup();
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32) }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const redirect = "http://127.0.0.1:45678/callback";
  const state = "cli-state-123";
  try {
    const page = await fetch(`${base}/login?redirect=${encodeURIComponent(redirect)}&state=${state}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /name="redirect" value="http:\/\/127\.0\.0\.1:45678\/callback"/);

    const signedUp = await fetch(`${base}/signup`, {
      method: "POST", redirect: "manual",
      body: new URLSearchParams({ email: "ada@example.com", password: PASSWORD, redirect, state }),
    });
    assert.equal(signedUp.status, 302);
    const back = new URL(signedUp.headers.get("location")!);
    assert.equal(back.origin + back.pathname, redirect);
    assert.equal(back.searchParams.get("state"), state);

    const exchanged = await fetch(`${base}/token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: back.searchParams.get("code") }),
    });
    assert.equal(exchanged.status, 200);
    const { token } = await exchanged.json() as { token: string };

    const call = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}` } });
    assert.equal((await call("/agents")).status, 200);
    assert.equal((await fetch(`${base}/token`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: back.searchParams.get("code") }),
    })).status, 401, "the code is single-use");

    assert.equal((await call("/logout", { method: "POST" })).status, 204);
    assert.equal((await call("/agents")).status, 401);
  } finally {
    server.close();
  }
});

test("the handoff refuses a callback that is not on this machine, and a wrong password shows the page again (D5, D7)", async () => {
  const db = await setup();
  await signup(db, { email: "ada@example.com", password: PASSWORD });
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32) }).listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const elsewhere = await fetch(`${base}/login`, {
      method: "POST", redirect: "manual",
      body: new URLSearchParams({ email: "ada@example.com", password: PASSWORD, redirect: "https://evil.example/cb", state: "s" }),
    });
    assert.equal(elsewhere.status, 400);
    assert.equal(elsewhere.headers.get("location"), null);

    const wrong = await fetch(`${base}/login`, {
      method: "POST", redirect: "manual",
      body: new URLSearchParams({ email: "ada@example.com", password: WRONG, redirect: "http://localhost:45678/cb", state: "s" }),
    });
    assert.equal(wrong.status, 401);
    assert.match(await wrong.text(), /Login failed; Invalid user ID or password\./);
  } finally {
    server.close();
  }
});

test("behind a tunnel the login throttle counts the client address from the configured header, not the connector's (P7.1 B-47)", async () => {
  const db = await setup();
  const server = createServer(db, { pollMs: 10, secret: randomBytes(32), clientIpHeader: "CF-Connecting-IP" }).listen(0);
  try {
    await fetch(`http://localhost:${(server.address() as AddressInfo).port}/login`, {
      method: "POST", headers: { "cf-connecting-ip": "203.0.113.9" },
      body: new URLSearchParams({ email: "nobody@example.com", password: WRONG, redirect: "http://localhost:45678/cb", state: "s" }),
    });
    const { rows } = await db.query("SELECT key FROM login_throttle WHERE key LIKE 'ip:%'");
    assert.deepEqual(rows, [{ key: "ip:203.0.113.9" }]);
  } finally {
    server.close();
  }
});
