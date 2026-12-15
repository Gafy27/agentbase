// The running config's overrides reach the registries: provider sizes and default sizes, agent models, and the idle timeout.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "./config.ts";
import { agentNamed, configuredAgents } from "./agents/registry.ts";
import { runtimeConfig, setRuntimeConfig } from "./runtime.ts";
import { configuredSandboxes, sandboxNamed } from "./sandbox/index.ts";
import { defaultIdleMinutes, SandboxRecordSchema } from "./sandbox/record.ts";

const withConfig = (body: object, run: () => void) => {
  const before = runtimeConfig();
  setRuntimeConfig(Config.parse(body));
  try {
    run();
  } finally {
    setRuntimeConfig(before);
  }
};

test("without a running config the registries are the providers' and agents' own definitions", () => {
  assert.deepEqual(sandboxNamed("daytona").limits.sizes, { cpu: [1, 4], memory: [1, 8] });
  assert.ok(agentNamed("codex").models.length > 0);
  assert.equal(defaultIdleMinutes(), 10);
});

test("config.json's sandbox.sizes and defaultSizes replace a provider's own, and records are checked against them", () => {
  withConfig({ sandbox: { sizes: { daytona: { cpu: [1, 16], memory: [1, 32] } }, defaultSizes: { daytona: { cpu: 2, memory_gib: 4 } }, idleMinutes: 20 } }, () => {
    const daytona = sandboxNamed("daytona");
    assert.deepEqual(daytona.limits.sizes, { cpu: [1, 16], memory: [1, 32] });
    assert.deepEqual(daytona.limits.defaults, { cpu: 2, memory_gib: 4 });
    assert.deepEqual(configuredSandboxes().find((p) => p.name === "daytona")?.limits.sizes, { cpu: [1, 16], memory: [1, 32] });
    assert.equal(SandboxRecordSchema.safeParse({ provider: "daytona", cpu: 12, memory_gib: 24 }).success, true);
    assert.equal(defaultIdleMinutes(), 20);
  });
  assert.equal(SandboxRecordSchema.safeParse({ provider: "daytona", cpu: 12, memory_gib: 24 }).success, false, "back to the provider's own limits");
});

test("config.json's agents.<name>.models replaces the agent's own list; the first is the default", () => {
  withConfig({ agents: { codex: { models: [{ id: "gpt-next", name: "GPT Next" }] } } }, () => {
    assert.deepEqual(agentNamed("codex").models.map((m) => m.id), ["gpt-next"]);
    assert.deepEqual(configuredAgents().find((a) => a.name === "codex")?.models.map((m) => m.id), ["gpt-next"]);
    assert.notDeepEqual(agentNamed("grok").models.map((m) => m.id), ["gpt-next"], "other agents keep their own");
  });
});
