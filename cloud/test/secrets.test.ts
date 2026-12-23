// P2.2 done-when and rules 2 and 3: no route returns a sealed value, and a provider key in a log line is stored as a marker.
import { SELF, env, fetchMock, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rules, workerRoutes } from "../src/routes";
import type { Key } from "../../src/contract/routes.ts";
import { loadSettings, vaultKeyring } from "../src/settings";
import { log } from "../src/log";
import { sealColumn } from "../src/vault";
import { userObject } from "../src/access";

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const VERIFIER = "v".repeat(43);
const PROVIDER_KEY = "sk-ant-api03-PLAINTEXTSECRETVALUE000000000000";

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => {
  fetchMock.deactivate();
  vi.restoreAllMocks();
});

async function signInAdmin(user: string): Promise<string> {
  fetchMock
    .get(WORKOS)
    .intercept({ path: "/user_management/authenticate", method: "POST" })
    .reply(200, { user: { id: user, email: `${user.toLowerCase()}@example.test` }, access_token: "x" });
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "cli-code", code_verifier: VERIFIER, redirect_uri: "http://127.0.0.1:53123/callback" }),
  });
  const body = (await res.json()) as { session: string };
  return body.session;
}

describe("secrets never leave the Worker", () => {
  it("rule 2: no route's response contains a stored sealed value or its plaintext", async () => {
    const user = `user_01T${crypto.randomUUID().replace(/-/g, "")}`;
    const session = await signInAdmin(user);

    // A stored provider key, sealed the way a connection row stores it, written straight into the user's object.
    const keyring = vaultKeyring(loadSettings(env));
    const { sealed, key_id } = sealColumn(keyring, PROVIDER_KEY);
    await runInDurableObject(userObject(env, user), async (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO sandbox_connections (user_id, provider, name, sealed, key_id) VALUES (?, 'anthropic', 'default', ?, ?)",
        user,
        sealed,
        key_id,
      );
    });

    const sealedB64 = Buffer.from(sealed).toString("base64");
    const sealedB64Url = Buffer.from(sealed).toString("base64url");
    const getRoutes = [
      ...workerRoutes.filter((route) => route.method === "GET").map(({ method, path }) => ({ method, path })),
      ...(Object.keys(rules) as Key[]).filter((key) => key.startsWith("GET ")).map((key) => ({ method: "GET", path: key.slice(4) })),
    ];
    expect(getRoutes.length).toBeGreaterThan(0);

    for (const route of getRoutes) {
      const path = route.path.replace(/:\w+/g, "00000000-0000-0000-0000-000000000000");
      const res = await SELF.fetch(`${ORIGIN}${path}`, { headers: { authorization: `Bearer ${session}` } });
      const text = await res.text();
      const where = `${route.method} ${route.path}`;
      expect(text, where).not.toContain(PROVIDER_KEY);
      expect(text, where).not.toContain(sealedB64);
      expect(text, where).not.toContain(sealedB64Url);
    }
  });
});

describe("logs are scrubbed before they are written", () => {
  it("rule 3: a provider key in a log message is stored as [redacted], never as the value", () => {
    const written: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => written.push(line));

    log("error", `upstream rejected ${PROVIDER_KEY}`, { request_id: "r1", detail: { key: PROVIDER_KEY } });

    expect(written).toHaveLength(1);
    expect(written[0]).not.toContain(PROVIDER_KEY);
    expect(written[0]).toContain("[redacted: Anthropic API key]");
    expect(() => JSON.parse(written[0])).not.toThrow();
  });
});
