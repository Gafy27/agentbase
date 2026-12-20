// P2.5: git connections. A pasted key is sealed and listed without itself. A GitHub device sign-in keeps its device code sealed in the
// User object, and finishes with a stored connection, even after the object has been asked nothing for a while.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSettings, vaultKeyring } from "../src/settings";
import { openColumn } from "../src/vault";
import { userObject } from "../src/access";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const GITHUB = "https://github.com";
const GITHUB_API = "https://api.github.com";
const VERIFIER = "v".repeat(43);
const GITHUB_KEY = "github_pat_NOTAREALKEY_0123456789abcdefABCDEF0123456789";
const DEVICE_CODE = "dc-PLAINTEXT-DEVICE-CODE-0123456789";
const ACCESS = "ghu_PLAINTEXT_ACCESS_0123456789abcdef";
const REFRESH = "ghr_PLAINTEXT_REFRESH_0123456789abcdef";

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
});

async function signIn(user: string): Promise<string> {
  fetchMock
    .get(WORKOS)
    .intercept({ path: "/user_management/authenticate", method: "POST" })
    .reply(200, { user: { id: user, email: `${user.toLowerCase()}@example.test` }, access_token: "x" });
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  return ((await res.json()) as { session: string }).session;
}

async function newUser(): Promise<{ user: string; session: string }> {
  const user = `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
  return { user, session: await signIn(user) };
}

function call(session: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${session}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function rowsOf(user: string, table: string) {
  return runInDurableObject(userObject(env, user), async (_instance, state) =>
    state.storage.sql.exec(`SELECT * FROM ${table}`).toArray(),
  );
}

/** Moves a stored sign-in's clock, as if time had passed while the object slept. */
async function rewindSignIn(user: string, id: string, columns: { next_at?: string; expires_at?: string }) {
  await runInDurableObject(userObject(env, user), async (_instance, state) => {
    if (columns.next_at) state.storage.sql.exec("UPDATE sign_ins SET next_at = ? WHERE id = ?", columns.next_at, id);
    if (columns.expires_at) state.storage.sql.exec("UPDATE sign_ins SET expires_at = ? WHERE id = ?", columns.expires_at, id);
  });
}

const PAST = "2000-01-01T00:00:00.000Z";

/** GitHub's device code answer, and the one poll answer each test needs. */
function deviceCodeAnswers(status = 200, body: object = { device_code: DEVICE_CODE, user_code: "WDJB-MJHT", verification_uri: `${GITHUB}/login/device`, expires_in: 900, interval: 5 }) {
  fetchMock.get(GITHUB).intercept({ path: "/login/device/code", method: "POST" }).reply(status, body);
}
function pollAnswers(body: object, status = 200) {
  fetchMock.get(GITHUB).intercept({ path: "/login/oauth/access_token", method: "POST" }).reply(status, body);
}

async function startGitHubSignIn(session: string) {
  deviceCodeAnswers();
  const res = await call(session, "POST", "/connections/github/sign-in", {});
  return { res, body: (await res.json()) as { flow: string; user_code: string; interval: number } };
}

describe("pasted keys", () => {
  it("a GitHub key is sealed, stored under the public account, and listed without itself", async () => {
    const { user, session } = await newUser();
    const res = await call(session, "POST", "/connections", { connector: "github", key: GITHUB_KEY });
    const created = await res.text();
    expect(res.status).toBe(201);
    expect(created).not.toContain(GITHUB_KEY);
    expect(JSON.parse(created)).toMatchObject({ connector: "github", account: "" });

    const listed = await call(session, "GET", "/connections");
    const text = await listed.text();
    expect(listed.status).toBe(200);
    expect(text).not.toContain(GITHUB_KEY);
    expect(JSON.parse(text)).toEqual([
      expect.objectContaining({ connector: "github", account: "", access: "read", broken: null, expires_at: null }),
    ]);

    const [row] = await rowsOf(user, "connections");
    const keyring = vaultKeyring(loadSettings(env));
    expect(row.sealed_key_id).toBe("test-1");
    expect(openColumn(keyring, row.sealed as unknown as Uint8Array, "test-1")).toBe(GITHUB_KEY);
  });

  it("a self-managed GitLab is stored under its host, and a reconnect replaces the key", async () => {
    const { user, session } = await newUser();
    const first = await call(session, "POST", "/connections", { connector: "gitlab", key: "glpat-first", base_url: "https://git.example.test/" });
    expect(await first.json()).toMatchObject({ connector: "gitlab", account: "git.example.test" });
    await call(session, "POST", "/connections", { connector: "gitlab", key: "glpat-second", base_url: "https://git.example.test" });

    const rows = await rowsOf(user, "connections");
    expect(rows).toHaveLength(1);
    expect(rows[0].account).toBe("git.example.test");
    expect(JSON.parse(rows[0].details as string)).toEqual({ provider: "gitlab", base_url: "https://git.example.test" });
    expect(openColumn(vaultKeyring(loadSettings(env)), rows[0].sealed as unknown as Uint8Array, "test-1")).toBe("glpat-second");
  });

  it("a Bitbucket Data Center takes a username, and GitHub does not", async () => {
    const { session } = await newUser();
    const bitbucket = await call(session, "POST", "/connections", {
      connector: "bitbucket",
      key: "bb-key",
      base_url: "https://bitbucket.corp.test",
      username: "ci-bot",
    });
    expect(bitbucket.status).toBe(201);
    expect(await bitbucket.json()).toMatchObject({ connector: "bitbucket", account: "bitbucket.corp.test" });

    const github = await call(session, "POST", "/connections", { connector: "github", key: GITHUB_KEY, username: "someone" });
    expect(github.status).toBe(400);
    expect(await github.json()).toMatchObject({ error: expect.stringContaining("username") });
  });

  it("a base URL with a user name, or a connector that does not exist, is refused and stores nothing", async () => {
    const { user, session } = await newUser();
    const userinfo = await call(session, "POST", "/connections", { connector: "gitlab", key: "k", base_url: "https://me:pw@git.example.test" });
    expect(userinfo.status).toBe(400);
    const unknown = await call(session, "POST", "/connections", { connector: "codeberg", key: "k" });
    expect(unknown.status).toBe(400);
    expect(await rowsOf(user, "connections")).toHaveLength(0);
  });

  it("deleting a connection removes it, and a second delete is 404", async () => {
    const { user, session } = await newUser();
    const { id } = (await (await call(session, "POST", "/connections", { connector: "github", key: GITHUB_KEY })).json()) as { id: string };
    const gone = await call(session, "DELETE", `/connections/${id}`);
    expect(gone.status).toBe(204);
    expect(await gone.text()).toBe("");
    expect(await rowsOf(user, "connections")).toHaveLength(0);
    expect((await call(session, "DELETE", `/connections/${id}`)).status).toBe(404);
  });
});

describe("connectors", () => {
  it("lists the three forges, with the GitHub App's Client ID on the one that signs in", async () => {
    const { session } = await newUser();
    const res = await call(session, "GET", "/connectors");
    expect(res.status).toBe(200);
    const connectors = (await res.json()) as Array<{ name: string; fields?: { name: string }[]; sign_in?: { app_client_id: string } }>;
    expect(connectors.map((c) => c.name)).toEqual(["github", "gitlab", "bitbucket"]);
    expect(connectors.find((c) => c.name === "github")).toMatchObject({ sign_in: { app_client_id: "Iv1.testclient" } });
    expect(connectors.find((c) => c.name === "gitlab")?.sign_in).toBeUndefined();
    expect(connectors.find((c) => c.name === "bitbucket")?.fields?.map((field) => field.name)).toEqual(["base_url", "username"]);
  });
});

describe("GitHub device sign-in", () => {
  it("starts with a sealed device code, and a sign-in for a connector that cannot sign in is 404", async () => {
    const { user, session } = await newUser();
    const { res, body } = await startGitHubSignIn(session);
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ user_code: "WDJB-MJHT", interval: 5 });
    expect(JSON.stringify(body)).not.toContain(DEVICE_CODE);

    const [row] = await rowsOf(user, "sign_ins");
    expect(row.connector).toBe("github");
    expect(Buffer.from(row.device_code as ArrayBuffer).toString("utf8")).not.toContain(DEVICE_CODE);
    expect(openColumn(vaultKeyring(loadSettings(env)), row.device_code as unknown as Uint8Array, "test-1")).toBe(DEVICE_CODE);

    const refused = await call(session, "POST", "/connections/gitlab/sign-in", {});
    expect(refused.status).toBe(404);
  });

  it("a sign-in GitHub refuses says why, and stores nothing", async () => {
    const { user, session } = await newUser();
    deviceCodeAnswers(404, { message: "Not Found" });
    const res = await call(session, "POST", "/connections/github/sign-in", { client_id: "Iv1.unknown" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("Iv1.unknown") });
    expect(await rowsOf(user, "sign_ins")).toHaveLength(0);
  });

  it("a poll sooner than GitHub's interval answers pending and does not ask GitHub", async () => {
    const { session } = await newUser();
    const { body } = await startGitHubSignIn(session);
    pollAnswers({ error: "authorization_pending" });
    const first = await call(session, "POST", `/connections/sign-ins/${body.flow}`);
    expect(await first.json()).toEqual({ state: "pending", interval: 5 });

    // No GitHub mock is left: an asked GitHub would fail the request with 502.
    const second = await call(session, "POST", `/connections/sign-ins/${body.flow}`);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ state: "pending", interval: 5 });
  });

  it("slow_down raises the interval", async () => {
    const { user, session } = await newUser();
    const { body } = await startGitHubSignIn(session);
    pollAnswers({ error: "slow_down", interval: 9 });
    const res = await call(session, "POST", `/connections/sign-ins/${body.flow}`);
    expect(await res.json()).toEqual({ state: "pending", interval: 9 });
    const [row] = await rowsOf(user, "sign_ins");
    expect(row.interval_seconds).toBe(9);
  });

  it("a sign-in that survives the object sleeping finishes and stores the connection", async () => {
    const { user, session } = await newUser();
    const { body } = await startGitHubSignIn(session);

    // The first poll is still pending. The object then sleeps: nothing is in memory, only the sign_ins row.
    pollAnswers({ error: "authorization_pending" });
    await call(session, "POST", `/connections/sign-ins/${body.flow}`);
    await rewindSignIn(user, body.flow, { next_at: PAST });

    // Later, GitHub approves. The token is read with the new token for the account's login.
    pollAnswers({ access_token: ACCESS, expires_in: 28800, refresh_token: REFRESH, token_type: "bearer" });
    fetchMock.get(GITHUB_API).intercept({ path: "/user", method: "GET" }).reply(200, { login: "octo" });
    const res = await call(session, "POST", `/connections/sign-ins/${body.flow}`);
    const answer = (await res.json()) as { state: string; id: string; connector: string; login: string };
    expect(res.status).toBe(200);
    expect(answer).toMatchObject({ state: "connected", connector: "github", login: "octo" });
    expect(JSON.stringify(answer)).not.toContain(ACCESS);

    const [connection] = await rowsOf(user, "connections");
    const keyring = vaultKeyring(loadSettings(env));
    expect(connection.account).toBe("");
    expect(connection.expires_at).not.toBeNull();
    expect(openColumn(keyring, connection.sealed as unknown as Uint8Array, "test-1")).toBe(ACCESS);
    expect(openColumn(keyring, connection.renewal as unknown as Uint8Array, "test-1")).toBe(REFRESH);
    expect(JSON.parse(connection.details as string)).toMatchObject({ provider: "github", app: { client_id: "Iv1.testclient", login: "octo" } });

    // The connection lists with who it signed in as, never the token.
    const listed = await (await call(session, "GET", "/connections")).text();
    expect(listed).toContain('"signed_in_as":"octo"');
    expect(listed).not.toContain(ACCESS);

    // The finished sign-in is gone, and the connection is the only copy.
    expect(await rowsOf(user, "sign_ins")).toHaveLength(0);
    expect((await call(session, "POST", `/connections/sign-ins/${body.flow}`)).status).toBe(404);
  });

  it("a denied sign-in is reported and removed", async () => {
    const { user, session } = await newUser();
    const { body } = await startGitHubSignIn(session);
    pollAnswers({ error: "access_denied" });
    const res = await call(session, "POST", `/connections/sign-ins/${body.flow}`);
    expect(await res.json()).toEqual({ state: "denied" });
    expect(await rowsOf(user, "sign_ins")).toHaveLength(0);
  });

  it("a sign-in past its ten minutes is expired without asking GitHub", async () => {
    const { user, session } = await newUser();
    const { body } = await startGitHubSignIn(session);
    await rewindSignIn(user, body.flow, { expires_at: PAST });
    const res = await call(session, "POST", `/connections/sign-ins/${body.flow}`);
    expect(await res.json()).toEqual({ state: "expired" });
    expect(await rowsOf(user, "sign_ins")).toHaveLength(0);
  });

  it("a sign-in is answered only to the user who started it", async () => {
    const started = await newUser();
    const other = await newUser();
    const { body } = await startGitHubSignIn(started.session);
    const res = await call(other.session, "POST", `/connections/sign-ins/${body.flow}`);
    expect(res.status).toBe(404);
    expect(await rowsOf(started.user, "sign_ins")).toHaveLength(1);
  });

  it("an answer with no sign-in id is 404", async () => {
    const { session } = await newUser();
    const res = await call(session, "POST", "/connections/sign-ins/00000000-0000-0000-0000-000000000000");
    expect(res.status).toBe(404);
  });
});
