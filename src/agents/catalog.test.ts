// The local registry and the shared catalog (src/agents/catalog.ts) must list the same agents. The Worker reads the catalog and the local
// server reads the registry, so a drift here would show a client two different lists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_CATALOG } from "./catalog.ts";
import { AGENT_LIST } from "./registry.ts";

test("the registry's agents are the catalog's, in order, with the same names, labels, binaries, logins, home variables and models", () => {
  const local = AGENT_LIST.map((agent) => ({
    name: agent.name,
    label: agent.label,
    binary: agent.binary,
    provider: agent.login.provider,
    apiKey: agent.login.fromApiKey !== undefined,
    homeEnv: agent.home.env,
    models: [...agent.models],
  }));
  assert.deepEqual(local, AGENT_CATALOG.map((entry) => ({ ...entry, models: [...entry.models] })));
});
