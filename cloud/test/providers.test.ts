// P2.3: provider keys and agent logins. A key is checked before it is stored, is sealed, and never comes back in a response.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings, vaultKeyring } from "../src/settings";
import { openColumn } from "../src/vault";
import { userObject } from "../src/access";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const E2B = "https://api.e2b.app";
const VERIFIER = "v".repeat(43);
const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";

const CLAUDE_LOGIN = JSON.stringify({
  claudeAiOauth: { accessToken: "sk-ant-oat01-ACCESSNOTREAL", refreshToken: "sk-ant-ort01-REFRESHNOTREAL", expiresAt: 4102444800000 },
});

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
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

/** An E2B check that accepts the key: the call carries it in X-API-KEY, and anything else fails the mock. */
function e2bAnswers(status: number, body: object = []) {
  fetchMock
    .get(E2B)
    .intercept({ path: (p: string) => p.startsWith("/v2/sandboxes"), method: "GET", headers: { "x-api-key": E2B_KEY } })
    .reply(status, body);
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

async function newUser(): Promise<{ user: string; session: string }> {
  const user = `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
  return { user, session: await signIn(user) };
}

describe("provider keys", () => {
  it("a valid key is checked, sealed, and listed without the key", async () => {
    const { user, session } = await newUser();
    e2bAnswers(200);

    const res = await call(session, "POST", "/providers", { provider: "e2b", key: E2B_KEY });
    const created = await res.text();
    expect(res.status).toBe(201);
    expect(created).not.toContain(E2B_KEY);
    expect(JSON.parse(created)).toMatchObject({ provider: "e2b", name: "default" });

    const listed = await call(session, "GET", "/providers");
    const text = await listed.text();
    expect(listed.status).toBe(200);
    expect(text).not.toContain(E2B_KEY);
    expect(JSON.parse(text).providers).toEqual([expect.objectContaining({ provider: "e2b", name: "default" })]);

    const [row] = await rowsOf(user, "sandbox_connections");
    const keyring = vaultKeyring(loadSettings(env));
    expect(row.key_id).toBe("test-1");
    const sealed = row.sealed as unknown as Uint8Array;
    expect(Buffer.from(sealed).toString("utf8")).not.toContain(E2B_KEY);
    expect(openColumn(keyring, sealed, "test-1")).toBe(E2B_KEY);
  });

  it("a refused key returns 400, stores no row, and the key is not logged", async () => {
    const { user, session } = await newUser();
    e2bAnswers(401, { message: "invalid key" });
    const written: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => written.push(line));
    vi.spyOn(console, "error").mockImplementation((line: string) => written.push(line));

    const res = await call(session, "POST", "/providers", { provider: "e2b", key: E2B_KEY });
    expect(res.status).toBe(400);
    expect(await rowsOf(user, "sandbox_connections")).toHaveLength(0);
    expect(written.join("\n")).not.toContain(E2B_KEY);
    expect(written.join("\n")).toContain(res.headers.get("x-request-id")!);
  });

  it("a key that cannot be checked returns 502 and stores no row", async () => {
    const { user, session } = await newUser();
    e2bAnswers(500, { message: "upstream" });

    const res = await call(session, "POST", "/providers", { provider: "e2b", key: E2B_KEY });
    expect(res.status).toBe(502);
    expect(await rowsOf(user, "sandbox_connections")).toHaveLength(0);
  });

  it("a 200 that is not an E2B sandbox list is not stored", async () => {
    const { user, session } = await newUser();
    e2bAnswers(200, { portal: true });

    const res = await call(session, "POST", "/providers", { provider: "e2b", key: E2B_KEY });
    expect(res.status).toBe(502);
    expect(await rowsOf(user, "sandbox_connections")).toHaveLength(0);
  });

  it("only e2b is accepted, and an unknown field is refused", async () => {
    const { session } = await newUser();
    expect((await call(session, "POST", "/providers", { provider: "daytona", key: E2B_KEY })).status).toBe(400);
    expect((await call(session, "POST", "/providers", { provider: "e2b", key: E2B_KEY, fields: {} })).status).toBe(400);
    expect((await call(session, "POST", "/providers", { provider: "e2b", key: E2B_KEY, name: "Bad Name" })).status).toBe(400);
  });

  it("a second key under the same name replaces the first; another name is kept beside it", async () => {
    const { user, session } = await newUser();
    e2bAnswers(200);
    e2bAnswers(200);
    e2bAnswers(200);

    await call(session, "POST", "/providers", { provider: "e2b", key: E2B_KEY });
    await call(session, "POST", "/providers", { provider: "e2b", key: E2B_KEY });
    await call(session, "POST", "/providers", { provider: "e2b", name: "work", key: E2B_KEY });

    expect(await rowsOf(user, "sandbox_connections")).toHaveLength(2);
    const { providers } = (await (await call(session, "GET", "/providers")).json()) as { providers: { name: string }[] };
    expect(providers.map((p) => p.name)).toEqual(["default", "work"]);
  });

  it("DELETE removes the named key, and a missing one is 404", async () => {
    const { user, session } = await newUser();
    e2bAnswers(200);
    await call(session, "POST", "/providers", { provider: "e2b", name: "work", key: E2B_KEY });

    const removed = await call(session, "DELETE", "/providers/e2b?name=work");
    expect(removed.status).toBe(200);
    expect(await rowsOf(user, "sandbox_connections")).toHaveLength(0);

    expect((await call(session, "DELETE", "/providers/e2b?name=work")).status).toBe(404);
    expect((await call(session, "DELETE", "/providers/daytona")).status).toBe(404);
  });

  it("a token without providers:write gets 403 and names the scope", async () => {
    const { session } = await newUser();
    const minted = await call(session, "POST", "/tokens", { name: "reader", scopes: ["machines:read"] });
    const { token } = (await minted.json()) as { token: string };

    const write = await call(token, "POST", "/providers", { provider: "e2b", key: E2B_KEY });
    expect(write.status).toBe(403);
    expect(await write.json()).toMatchObject({ scope: "providers:write" });
    expect((await call(token, "GET", "/providers")).status).toBe(403);
  });
});

describe("agent logins", () => {
  it("a Claude login file is stored sealed and listed without its tokens", async () => {
    const { user, session } = await newUser();

    const res = await call(session, "POST", "/subscriptions", { provider: "anthropic", credentials: CLAUDE_LOGIN });
    const created = await res.text();
    expect(res.status).toBe(201);
    expect(created).not.toContain("ACCESSNOTREAL");
    expect(JSON.parse(created)).toMatchObject({ provider: "anthropic", expires_at: expect.any(String) });

    const listed = await (await call(session, "GET", "/subscriptions")).text();
    expect(listed).not.toContain("ACCESSNOTREAL");
    expect(listed).not.toContain("REFRESHNOTREAL");
    expect(JSON.parse(listed).subscriptions).toEqual([expect.objectContaining({ provider: "anthropic" })]);

    const [row] = await rowsOf(user, "subscriptions");
    expect(openColumn(vaultKeyring(loadSettings(env)), row.sealed as unknown as Uint8Array, "test-1")).toBe(CLAUDE_LOGIN);
  });

  it("a login that is not that provider's file is refused and nothing is stored", async () => {
    const { user, session } = await newUser();
    const notJson = await call(session, "POST", "/subscriptions", { provider: "anthropic", credentials: "not json" });
    const missingRefresh = await call(session, "POST", "/subscriptions", {
      provider: "anthropic",
      credentials: JSON.stringify({ claudeAiOauth: { accessToken: "a", expiresAt: 1 } }),
    });
    const unknownProvider = await call(session, "POST", "/subscriptions", { provider: "claude", credentials: CLAUDE_LOGIN });

    expect([notJson.status, missingRefresh.status, unknownProvider.status]).toEqual([400, 400, 400]);
    expect(await rowsOf(user, "subscriptions")).toHaveLength(0);
  });

  it("Codex's and Grok's login files are accepted", async () => {
    const { session } = await newUser();
    const codex = await call(session, "POST", "/subscriptions", { provider: "openai", credentials: JSON.stringify({ OPENAI_API_KEY: "sk-test-NOTREAL" }) });
    const grok = await call(session, "POST", "/subscriptions", {
      provider: "xai",
      credentials: JSON.stringify({ "acct-1": { key: "xai-NOTREAL", refresh_token: "xai-refresh-NOTREAL", extra: 1 } }),
    });
    expect([codex.status, grok.status]).toEqual([201, 201]);
  });
});
