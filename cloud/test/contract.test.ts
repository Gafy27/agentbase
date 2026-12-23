// The shared contract scenario (test/contract/scenario.ts) on the Worker. The same file runs on the local host (src/api/contract.test.ts),
// so the two hosts are held to one surface. The sandbox provider is an in-memory fake, as in machines.test.ts; the forges and the
// Worker's own sign-in are answered by fetchMock.
import { SELF, fetchMock } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkNotServed, runScenario, uncovered, type ScenarioHost } from "../../test/contract/scenario.ts";

// The fake E2B. Only the key GOOD_KEY is accepted; every other key is refused, as the scenario expects.
const GOOD_KEY = "e2b_SCENARIO_GOOD_0123456789abcdef";
const REFUSED_KEY = "e2b_SCENARIO_REFUSED_0123456789abcdef";

const fake = vi.hoisted(() => {
  const sandboxes = new Map<string, { id: string; state: "running" | "paused"; metadata: Record<string, string> }>();
  let seq = 0;
  const driver = {
    timeout: { min: 1, max: 1440 },
    sizes: { fixed: true },
    async check(key: string) {
      return key.startsWith("e2b_SCENARIO_GOOD_") ? "ok" : "refused";
    },
    async create(_key: string, options: { metadata: Record<string, string> }) {
      const id = `sbx_scn_${++seq}`;
      sandboxes.set(id, { id, state: "running", metadata: options.metadata });
      return id;
    },
    async pause(_key: string, id: string) {
      sandboxes.get(id)!.state = "paused";
    },
    async resume(_key: string, id: string) {
      sandboxes.get(id)!.state = "running";
    },
    async destroy(_key: string, id: string) {
      sandboxes.delete(id);
    },
    async list(_key: string) {
      return [...sandboxes.values()];
    },
    async run(_key: string, id: string) {
      if (!sandboxes.has(id)) throw new Error("gone");
      return "ok\n";
    },
    async start(_key: string, id: string) {
      if (!sandboxes.has(id)) throw new Error("gone");
      return "4242";
    },
    isGone: () => false,
  };
  return { sandboxes, driver };
});

vi.mock("../src/e2b", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/e2b")>()),
  e2b: fake.driver,
}));

const ORIGIN = "http://localhost:8787";
const WORKOS = "https://api.workos.com";
const GITHUB = "https://github.com";
const VERIFIER = "v".repeat(43);
const CLAUDE_LOGIN = JSON.stringify({
  claudeAiOauth: { accessToken: "sk-ant-oat01-SCENARIONOTREAL", refreshToken: "sk-ant-ort01-SCENARIONOTREAL", expiresAt: 4102444800000 },
});

beforeEach(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fake.sandboxes.clear();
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

/** The host the scenario talks to: the Worker itself, with a session of its own and the fixtures its fakes accept. */
async function hostFor(user: string): Promise<ScenarioHost> {
  const token = await signIn(user);
  // GitHub's device-code answer, for the sign-in the scenario starts. Persistent: the scenario calls it once, and the check below may too.
  fetchMock
    .get(GITHUB)
    .intercept({ path: "/login/device/code", method: "POST" })
    .reply(200, { device_code: "dc-SCENARIO", user_code: "SCEN-ARIO", verification_uri: `${GITHUB}/login/device`, expires_in: 900, interval: 5 })
    .persist();
  // GitHub's answer to a poll before anyone approves: still pending.
  fetchMock
    .get(GITHUB)
    .intercept({ path: "/login/oauth/access_token", method: "POST" })
    .reply(200, { error: "authorization_pending", error_description: "pending", interval: 5 })
    .persist();
  return {
    send: (request: Request) => SELF.fetch(request),
    token,
    fixtures: {
      provider: "e2b",
      providerKey: GOOD_KEY,
      refusedProviderKey: REFUSED_KEY,
      loginProvider: "anthropic",
      loginCredentials: CLAUDE_LOGIN,
    },
  };
}

describe("the shared contract scenario on the Worker", () => {
  it("answers every route the scenario covers in the contract's shapes, and every route it does not serve with 404 NOT_AVAILABLE", async () => {
    const host = await hostFor(`user_01SCN${crypto.randomUUID().replace(/-/g, "")}`);
    const exercised = await runScenario(host);
    expect(uncovered(exercised)).toEqual([]);
    await checkNotServed(host);
  }, 30_000); // the scenario runs every route in order, a turn and its stream included: it is slower than one request
});
