// The shared surface of the API, run on the local host: the contract's scenario (contract/test/scenario.ts) against createApi, with a fake
// sandbox and a fake GitHub. Every route the local host serves is exercised here or by its own tests; the Worker runs the same scenario
// (cloud/test/contract.test.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Config } from "../config.ts";
import { tempDb } from "../test-db.ts";
import { createApi } from "./routes.ts";
import { DeviceSignIns } from "../connectors/github/sign-in.ts";
import { fakeSandbox } from "../session/fake-sandbox.ts";
import { checkNotServed, runScenario, uncovered, type ScenarioHost } from "../../test/contract/scenario.ts";
import { NOT_ON_WORKER } from "../contract/worker.ts";
import { contract } from "../contract/routes.ts";

const TOKEN = randomBytes(32).toString("base64url");
const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-subscription-token", refreshToken: "sk-ant-ort01-refresh", expiresAt: Date.now() + 3_600_000 } });

/** The GitHub answers a device flow needs, so a sign-in runs with no network. */
const GITHUB = {
  "https://github.com/login/device/code": { device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 },
  "https://github.com/login/oauth/access_token": { access_token: "ghu_scenario", expires_in: 28800, refresh_token: "ghr_scenario" },
  "https://api.github.com/user": { login: "octocat" },
};
const fakeFetch = (async (url: string) => new Response(JSON.stringify(GITHUB[url as keyof typeof GITHUB]), { status: 200 })) as unknown as typeof globalThis.fetch;

function localHost(t: { after(fn: () => void): void }): ScenarioHost {
  const db = tempDb();
  t.after(() => db.close());
  const config = Config.parse({ dataDir: db.dir, token: TOKEN, sealKey: randomBytes(32).toString("base64"), github: { appClientId: "Iv23scenario" } });
  // The fake's sandbox lifecycle: a sandbox is created on first use, and pause, resume and destroy succeed at once (the scenario checks the
  // machine's state, not the provider's calls, which the session tests cover).
  const fake = fakeSandbox("pty");
  const adapter = { ...fake.adapter, suspend: async () => undefined, resume: async () => undefined, destroy: async () => undefined, list: async () => [] };
  const api = createApi(db, {
    config, secret: Buffer.alloc(32, 1),
    probe: async (_provider, key) => { if (key !== "e2b-good-key") throw new Error(`unknown key ${key}`); },
    sandbox: () => adapter as typeof fake.adapter,
    signIns: new DeviceSignIns({ fetch: fakeFetch }),
  });
  return {
    send: (request) => api.handle(request),
    token: TOKEN,
    fixtures: { provider: "e2b", providerKey: "e2b-good-key", refusedProviderKey: "bad-key", loginProvider: "anthropic", loginCredentials: LOGIN },
  };
}

test("the shared surface: the contract's scenario passes on the local host, and covers every route it serves", async (t) => {
  const exercised = await runScenario(localHost(t));
  assert.deepEqual(uncovered(exercised), []);
});

test("the local host serves every route in the contract: none of them answers the Worker's not-available 404", async (t) => {
  const host = localHost(t);
  for (const key of NOT_ON_WORKER) {
    const [method, pattern] = key.split(" ") as [string, string];
    const path = pattern.replace(/:(\w+)/g, "x");
    const response = await host.send(new Request(`http://host${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" }));
    const text = await response.text();
    assert.ok(!text.includes("not available on this server"), `${key} is served locally`);
  }
  assert.ok(Object.keys(contract).length > NOT_ON_WORKER.length);
});

test("the scenario's not-served check is the same check a Worker runs", async (t) => {
  // On the local host the routes are served, so the not-served check is expected to fail on the first one: it proves the check is real.
  await assert.rejects(checkNotServed(localHost(t)));
});
