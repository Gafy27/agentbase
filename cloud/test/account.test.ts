// Phase 1.3: logout and account deletion. Each test is one line of the phase's "Done when" or one of its rules.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);

const uid = () => `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
const emailFor = (user: string) => `${user.toLowerCase()}@example.test`;

interface SignedIn {
  user_id: string;
  session: string;
  refresh: string;
}

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

/** A CLI or desktop sign-in. Each call is a new sign-in family, as a second device would make. */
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
  return SELF.fetch(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const stubOf = (user: string) => env.USER.get(env.USER.idFromName(user));

/** Row counts in one user's Durable Object, read directly, so the test sees storage and not what a route claims. */
function rowCounts(user: string) {
  return runInDurableObject(stubOf(user), (_instance, state) => {
    const count = (table: string) => Number(state.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0]?.n ?? 0);
    return { users: count("users"), tokens: count("tokens"), account: count("account"), machines: count("machines") };
  });
}

/** Adds a machine row. A null sandbox id is a device machine, which has no sandbox to destroy. */
function addMachine(user: string, provider: string, sandboxId: string | null): Promise<void> {
  return runInDurableObject(stubOf(user), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO machines (id, user_id, name, provider, provider_sandbox_id, timeout_minutes) VALUES (?, ?, ?, ?, ?, 60)",
      crypto.randomUUID(),
      user,
      `m-${crypto.randomUUID().slice(0, 8)}`,
      provider,
      sandboxId,
    );
  });
}

describe("logout", () => {
  it("ends the caller's sign-in: its session and refresh token return 401, the other device still works", async () => {
    const user = uid();
    const cli = await signIn(user);
    const desktop = await signIn(user);

    const out = await call("POST", "/auth/logout", cli.session);
    expect(out.status).toBe(200);

    expect((await call("GET", "/machines", cli.session)).status).toBe(401);
    expect((await call("POST", "/auth/refresh", cli.refresh)).status).toBe(401);
    expect((await call("GET", "/machines", desktop.session)).status).toBe(200);
  });

  it("refuses an API token: logout is for a session only", async () => {
    const user = uid();
    const signed = await signIn(user);
    const created = await call("POST", "/tokens", signed.session, { name: "agent", scopes: ["machines:read"] });
    const api = ((await created.json()) as { token: string }).token;
    expect((await call("POST", "/auth/logout", api)).status).toBe(401);
  });

  it("refuses a request with no token", async () => {
    expect((await call("POST", "/auth/logout")).status).toBe(401);
  });
});

describe("account deletion", () => {
  it("a confirmation that is not the account's email changes nothing", async () => {
    const user = uid();
    const signed = await signIn(user);
    const res = await call("DELETE", "/account", signed.session, { confirm: "someone@else.test" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain("someone@else.test");
    expect((await call("GET", "/machines", signed.session)).status).toBe(200);
    expect((await rowCounts(user)).users).toBe(1);
  });

  it("matches the email without regard to case", async () => {
    const user = uid();
    const signed = await signIn(user);
    const res = await call("DELETE", "/account", signed.session, { confirm: emailFor(user).toUpperCase() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, sandboxes_left: [], backups_left: [] });
  });

  it("refuses a body without a confirmation", async () => {
    const signed = await signIn();
    const res = await call("DELETE", "/account", signed.session, {});
    expect(res.status).toBe(400);
  });

  it("needs the admin scope: an API token without it gets 403", async () => {
    const user = uid();
    const signed = await signIn(user);
    const created = await call("POST", "/tokens", signed.session, { name: "agent", scopes: ["machines:read"] });
    const api = ((await created.json()) as { token: string }).token;
    const res = await call("DELETE", "/account", api, { confirm: emailFor(user) });
    expect(res.status).toBe(403);
    expect((await rowCounts(user)).users).toBe(1);
  });

  it("a deleted account's tokens all return 401, and the storage is empty", async () => {
    const user = uid();
    const signed = await signIn(user);
    const other = await signIn(user);
    await addMachine(user, "device", null);

    const res = await call("DELETE", "/account", signed.session, { confirm: emailFor(user) });
    expect(res.status).toBe(200);

    expect((await call("GET", "/machines", signed.session)).status).toBe(401);
    expect((await call("GET", "/machines", other.session)).status).toBe(401);
    expect((await call("POST", "/auth/refresh", other.refresh)).status).toBe(401);
    expect(await rowCounts(user)).toEqual({ users: 0, tokens: 0, account: 0, machines: 0 });
  });

  it("a sandbox that cannot be destroyed is listed, and the account is still deleted", async () => {
    const user = uid();
    const signed = await signIn(user);
    await addMachine(user, "e2b", "sbx_leftover");
    await addMachine(user, "device", null);

    const res = await call("DELETE", "/account", signed.session, { confirm: emailFor(user) });
    const body = (await res.json()) as { deleted: boolean; sandboxes_left: { provider: string; provider_sandbox_id: string }[] };

    expect(res.status).toBe(200);
    expect(body.deleted).toBe(true);
    expect(body.sandboxes_left).toHaveLength(1);
    expect(body.sandboxes_left[0]).toMatchObject({ provider: "e2b", provider_sandbox_id: "sbx_leftover" });
    expect((await rowCounts(user)).machines).toBe(0);
  });

  it("signing in after deletion creates an empty account with the same id; old tokens stay dead", async () => {
    const user = uid();
    const old = await signIn(user);
    await call("DELETE", "/account", old.session, { confirm: emailFor(user) });

    const fresh = await signIn(user);
    expect(fresh.user_id).toBe(user);
    expect((await call("GET", "/machines", fresh.session)).status).toBe(200);
    expect((await call("GET", "/machines", old.session)).status).toBe(401);
    expect(await rowCounts(user)).toMatchObject({ users: 1, tokens: 2, account: 1, machines: 0 });
  });
});
