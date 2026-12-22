// GET /git/repos: the repositories a forge connection can see (the local listGitRepos). A GitHub sign-in's token is renewed before the list
// when it ends soon, and a refresh the forge ended marks the connection broken. The forge is an in-memory fake (fetchMock): no call goes
// anywhere else.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { userObject } from "../src/access";
import { loadSettings, vaultKeyring } from "../src/settings";
import { openColumn, sealColumn } from "../src/vault";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const GITHUB = "https://github.com";
const GITHUB_API = "https://api.github.com";
const VERIFIER = "v".repeat(43);
const GITHUB_KEY = "github_pat_NOTAREALKEY_0123456789abcdefABCDEF0123456789";
const ACCESS = "ghu_PLAINTEXT_ACCESS_0123456789abcdef";
const REFRESH = "ghr_PLAINTEXT_REFRESH_0123456789abcdef";
const APP_CLIENT = "Iv23liv6sHimEfVTA4Db";
const LIST_PATH = "/user/repos?per_page=100&sort=updated";
const REPO = { full_name: "team/app", clone_url: "https://github.com/team/app.git", default_branch: "main", private: true };
const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

async function newUser(): Promise<{ user: string; session: string }> {
  const user = `user_01REPO${crypto.randomUUID().replace(/-/g, "")}`;
  fetchMock
    .get(WORKOS)
    .intercept({ path: "/user_management/authenticate", method: "POST" })
    .reply(200, { user: { id: user, email: `${user.toLowerCase()}@example.test` }, access_token: "x" });
  // Each user signs in from its own address: the auth limiter counts per IP.
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": user },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  return { user, session: ((await res.json()) as { session: string }).session };
}

function call(session: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${session}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** The forge's repository list, for a token. Without a token, any token matches. */
function mockList(token: string | null, status = 200, body: string | object = [REPO]): void {
  fetchMock
    .get(GITHUB_API)
    .intercept({ path: LIST_PATH, method: "GET", ...(token !== null && { headers: { authorization: `Bearer ${token}` } }) })
    .reply(status, body);
}

/** The refresh a GitHub App sign-in makes: the answer GitHub gives it. */
function mockRefresh(status: number, body: string | object): void {
  fetchMock.get(GITHUB).intercept({ path: "/login/oauth/access_token", method: "POST" }).reply(status, body);
}

/** A GitHub App sign-in, stored as the device flow stores one: its token, its refresh token, and when the token ends. */
async function storeAppSignIn(user: string, expiresAt: string): Promise<void> {
  const keyring = vaultKeyring(loadSettings(env));
  const sealed = sealColumn(keyring, ACCESS);
  const renewal = sealColumn(keyring, REFRESH);
  await runInDurableObject(userObject(env, user), (instance) =>
    instance.saveConnection(user, {
      connector: "github",
      account: "",
      sealed,
      details: { provider: "github", base_url: GITHUB, app: { client_id: APP_CLIENT, login: "octo" } },
      expires_at: expiresAt,
      renewal,
    }),
  );
}

/** The stored token and refresh token of the GitHub connection, opened. */
async function storedTokens(user: string): Promise<{ access: string; refresh: string | null; expires_at: string | null; broken: string | null }> {
  const keyring = vaultKeyring(loadSettings(env));
  const [row] = await runInDurableObject(userObject(env, user), async (_instance, state) =>
    state.storage.sql.exec("SELECT sealed, sealed_key_id, renewal, renewal_key_id, expires_at, broken FROM connections WHERE connector = 'github'").toArray(),
  );
  return {
    access: openColumn(keyring, new Uint8Array(row!.sealed as ArrayBuffer), row!.sealed_key_id as string | null),
    refresh: row!.renewal === null ? null : openColumn(keyring, new Uint8Array(row!.renewal as ArrayBuffer), row!.renewal_key_id as string | null),
    expires_at: row!.expires_at as string | null,
    broken: row!.broken as string | null,
  };
}

describe("GET /git/repos", () => {
  it("lists the repositories a pasted GitHub key can see, in the contract's shape", async () => {
    const { session } = await newUser();
    await call(session, "POST", "/connections", { connector: "github", key: GITHUB_KEY });
    mockList(GITHUB_KEY);
    const res = await call(session, "GET", "/git/repos?provider=github");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([REPO]);
  });

  it("a forge with no repository list says so, and names the --repo way to start a session", async () => {
    const { session } = await newUser();
    const res = await call(session, "GET", "/git/repos?provider=gitlab");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "gitlab has no repository list yet: start the session with --repo <url>" });
  });

  it("GitHub, the default, asks for a connection while there is none", async () => {
    const { session } = await newUser();
    const res = await call(session, "GET", "/git/repos");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "connect github first: agentbase connect github" });
  });

  it("a sign-in whose token is not near its end is listed with that token, and nothing is renewed", async () => {
    const { user, session } = await newUser();
    await storeAppSignIn(user, new Date(Date.now() + 10 * DAY_MS).toISOString());
    mockList(ACCESS);
    const res = await call(session, "GET", "/git/repos?provider=github");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([REPO]);
    expect((await storedTokens(user)).access).toBe(ACCESS);
  });

  it("a sign-in whose token ends soon is renewed first, and the renewed pair replaces the stored one", async () => {
    const { user, session } = await newUser();
    await storeAppSignIn(user, new Date(Date.now() - 1000).toISOString());
    mockRefresh(200, { access_token: "ghu_renewed", refresh_token: "ghr_renewed", expires_in: 28800 });
    mockList("ghu_renewed");
    const res = await call(session, "GET", "/git/repos?provider=github");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([REPO]);
    const stored = await storedTokens(user);
    expect(stored.access).toBe("ghu_renewed");
    expect(stored.refresh).toBe("ghr_renewed");
    expect(Date.parse(stored.expires_at!)).toBeGreaterThan(Date.now() + 7 * 60 * 60 * 1000);
  });

  it("a refresh the forge ended marks the connection broken: the list says so, and the next one asks for a sign-in", async () => {
    const { user, session } = await newUser();
    await storeAppSignIn(user, new Date(Date.now() - 1000).toISOString());
    mockRefresh(400, { error: "bad_refresh_token", error_description: "The refresh token is invalid." });
    const first = await call(session, "GET", "/git/repos?provider=github");
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ error: "the GitHub sign-in ended: sign in to GitHub again" });
    expect((await storedTokens(user)).broken).toBe("the GitHub sign-in ended: sign in to GitHub again");

    // Broken: no call to the forge, and the connection is no longer usable.
    const second = await call(session, "GET", "/git/repos?provider=github");
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: "connect github first: agentbase connect github" });
  });

  it("a renewal that does not answer keeps the stored token, so the list runs with it", async () => {
    const { user, session } = await newUser();
    await storeAppSignIn(user, new Date(Date.now() - 1000).toISOString());
    mockRefresh(500, "unavailable");
    mockList(ACCESS);
    const res = await call(session, "GET", "/git/repos?provider=github");
    expect(res.status).toBe(200);
    expect((await storedTokens(user)).access).toBe(ACCESS);
    expect((await storedTokens(user)).broken).toBeNull();
  });

  it("a forge that refuses the list answers 502 with its own message, which never carries the token", async () => {
    const { session } = await newUser();
    await call(session, "POST", "/connections", { connector: "github", key: GITHUB_KEY });
    mockList(GITHUB_KEY, 401, { message: "Bad credentials" });
    const res = await call(session, "GET", "/git/repos?provider=github");
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).toContain("GitHub refused the repository list (HTTP 401)");
    expect(text).not.toContain(GITHUB_KEY);
  });
});
