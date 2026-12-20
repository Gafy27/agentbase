// P3.3: POST /import. Every row is checked before anything is written, each value is sealed under the active key, a name the account
// already holds is skipped and reported, and only the admin scope may import. The CLI side is in src/cli/cloud-import.test.ts.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSettings, vaultKeyring } from "../src/settings";
import { openColumn } from "../src/vault";
import { userObject } from "../src/access";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const E2B_KEY = "e2b_NOTAREALKEY_0123456789abcdef0123456789";
const FORGE_KEY = "ghp_NOTAREALTOKEN0123456789abcdefghijkl";
const FORGE_RENEWAL = "ghr_NOTAREALRENEWAL0123456789abcdefgh";
const LOGIN = JSON.stringify({
  claudeAiOauth: { accessToken: "sk-ant-oat01-ACCESSNOTREAL", refreshToken: "sk-ant-ort01-REFRESHNOTREAL", expiresAt: 4102444800000 },
});
const EXPIRES = "2030-01-01T00:00:00.000Z";
const SECRETS = [E2B_KEY, FORGE_KEY, FORGE_RENEWAL, "sk-ant-ort01-REFRESHNOTREAL"];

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

function call(token: string, method: string, path: string, body?: unknown) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** One of each kind of row, as the CLI sends them. */
function importBody(overrides: Record<string, unknown> = {}) {
  return {
    machines: [{ name: "dev", provider: "e2b", connection: "default", image: null, timeout_minutes: 30 }],
    sandbox_connections: [{ provider: "e2b", name: "default", key: E2B_KEY }],
    subscriptions: [{ provider: "anthropic", credentials: LOGIN, expires_at: EXPIRES }],
    connections: [
      {
        connector: "github",
        account: "github.com",
        details: { provider: "github", base_url: "https://github.com", app: { client_id: "Iv1.testclient", login: "octo" } },
        access: "write",
        key: FORGE_KEY,
        expires_at: EXPIRES,
        renewal: FORGE_RENEWAL,
      },
    ],
    ...overrides,
  };
}

async function rowsOf(user: string, table: string) {
  return runInDurableObject(userObject(env, user), async (_instance, state) => state.storage.sql.exec(`SELECT * FROM ${table}`).toArray());
}

/** A new account with an admin session, so each test starts with nothing stored. */
async function freshAccount() {
  const user = `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
  return { user, session: await signIn(user) };
}

describe("import (P3.3)", () => {
  it("copies every row, seals each value under the active key, and stores no plaintext", async () => {
    const { user, session } = await freshAccount();
    const res = await call(session, "POST", "/import", importBody());
    expect(res.status).toBe(200);
    const report = (await res.json()) as { imported: { kind: string; name: string }[]; skipped: unknown[] };
    expect(report.imported).toEqual([
      { kind: "machines", name: "dev" },
      { kind: "sandbox_connections", name: "e2b/default" },
      { kind: "subscriptions", name: "anthropic" },
      { kind: "connections", name: "github/github.com" },
    ]);
    expect(report.skipped).toEqual([]);

    const keyring = vaultKeyring(loadSettings(env));
    const [key] = await rowsOf(user, "sandbox_connections");
    expect(key.key_id).toBe(keyring.active.id);
    expect(openColumn(keyring, new Uint8Array(key.sealed as ArrayBuffer), key.key_id as string)).toBe(E2B_KEY);

    const [conn] = await rowsOf(user, "connections");
    expect(conn.sealed_key_id).toBe(keyring.active.id);
    expect(openColumn(keyring, new Uint8Array(conn.renewal as ArrayBuffer), conn.renewal_key_id as string)).toBe(FORGE_RENEWAL);
    expect(conn.access).toBe("write");

    const [machine] = await rowsOf(user, "machines");
    expect(machine.provider_sandbox_id).toBeNull();
    expect(machine.state).toBeNull();

    for (const table of ["sandbox_connections", "subscriptions", "connections"]) {
      for (const row of await rowsOf(user, table)) {
        for (const value of Object.values(row)) {
          const text = value instanceof ArrayBuffer ? Buffer.from(value).toString("utf8") : String(value);
          for (const secret of SECRETS) expect(text.includes(secret)).toBe(false);
        }
      }
    }
  });

  it("a second import skips every row and writes nothing", async () => {
    const { user, session } = await freshAccount();
    await call(session, "POST", "/import", importBody());
    const before = await Promise.all(["machines", "sandbox_connections", "subscriptions", "connections"].map((t) => rowsOf(user, t)));

    const res = await call(session, "POST", "/import", importBody());
    const report = (await res.json()) as { imported: unknown[]; skipped: { kind: string; name: string }[] };
    expect(report.imported).toEqual([]);
    expect(report.skipped).toHaveLength(4);
    const after = await Promise.all(["machines", "sandbox_connections", "subscriptions", "connections"].map((t) => rowsOf(user, t)));
    expect(after).toEqual(before);
  });

  it("a row that fails its check stores nothing, and the answer names the field, not the value", async () => {
    const { user, session } = await freshAccount();
    const bad = importBody({ subscriptions: [{ provider: "anthropic", credentials: "{}", expires_at: EXPIRES }] });
    const res = await call(session, "POST", "/import", bad);
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("subscriptions.0.credentials");
    for (const secret of SECRETS) expect(text.includes(secret)).toBe(false);

    for (const table of ["machines", "sandbox_connections", "subscriptions", "connections"]) {
      expect(await rowsOf(user, table)).toEqual([]);
    }
  });

  it("refuses a sandbox id on a machine, and a timeout the provider does not allow", async () => {
    const { session } = await freshAccount();
    const withSandbox = importBody({
      machines: [{ name: "dev", provider: "e2b", connection: "default", image: null, timeout_minutes: 30, provider_sandbox_id: "sbx_1" }],
    });
    expect((await call(session, "POST", "/import", withSandbox)).status).toBe(400);

    const longTimeout = importBody({ machines: [{ name: "dev", provider: "e2b", connection: "default", image: null, timeout_minutes: 100000 }] });
    const res = await call(session, "POST", "/import", longTimeout);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("machines.0.timeout_minutes");
  });

  it("a name the account already holds is skipped, and a destroyed machine's name is free again", async () => {
    const { user, session } = await freshAccount();
    await call(session, "POST", "/machines", { name: "dev", provider: "e2b" });

    const first = (await (await call(session, "POST", "/import", importBody())).json()) as { skipped: { kind: string; name: string }[] };
    expect(first.skipped).toContainEqual({ kind: "machines", name: "dev" });

    await runInDurableObject(userObject(env, user), async (_instance, state) => {
      state.storage.sql.exec("UPDATE machines SET state = 'destroyed'");
    });
    const second = (await (await call(session, "POST", "/import", importBody())).json()) as { imported: { kind: string; name: string }[] };
    expect(second.imported).toContainEqual({ kind: "machines", name: "dev" });
  });

  it("needs the admin scope: a token without it gets 403 naming the scope", async () => {
    const { session } = await freshAccount();
    const made = (await (await call(session, "POST", "/tokens", { name: "reader", scopes: ["machines:read"] })).json()) as { token: string };
    const res = await call(made.token, "POST", "/import", importBody());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ scope: "admin" });
  });

  it("nothing an import logs carries a value, even a failed one", async () => {
    const { session } = await freshAccount();
    const written: string[] = [];
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => void written.push(String(line)));
    }
    await call(session, "POST", "/import", importBody());
    await call(session, "POST", "/import", importBody({ connections: [{ connector: "github", account: "x", details: { provider: "gitlab", base_url: "https://github.com" }, access: "read", key: FORGE_KEY, expires_at: null, renewal: null }] }));
    for (const line of written) for (const secret of SECRETS) expect(line.includes(secret)).toBe(false);
  });

  it("no route returns an imported secret", async () => {
    const { session } = await freshAccount();
    await call(session, "POST", "/import", importBody());
    for (const path of ["/providers", "/subscriptions", "/connections", "/machines"]) {
      const text = await (await call(session, "GET", path)).text();
      for (const secret of SECRETS) expect(text.includes(secret)).toBe(false);
    }
  });
});
