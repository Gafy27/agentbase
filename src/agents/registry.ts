// Every agent provider the app runs (src/agents/agent.ts). Adding one is a folder under src/agents/ and one line here. Everything else reads
// agents through this file, so no other code names one.

import type { AgentProvider } from "./agent.ts";
import { claudeCode } from "./claude-code/index.ts";
import { codex } from "./codex/index.ts";
import { grok } from "./grok/index.ts";
import { z } from "zod";
import { runtimeConfig } from "../runtime.ts";

export const AGENT_LIST: readonly AgentProvider[] = [claudeCode, codex, grok];

// One name, binary, config dir and login provider per agent: a second agent with any of them would make the lookups below ambiguous, so it
// fails at load.
const KEYS: Record<string, (a: AgentProvider) => string> = { name: (a) => a.name, binary: (a) => a.binary, dir: (a) => a.dir, "login provider": (a) => a.login.provider };
for (const [field, keyOf] of Object.entries(KEYS)) {
  const values = AGENT_LIST.map(keyOf);
  const dup = values.find((v, i) => values.indexOf(v) !== i);
  if (dup !== undefined) throw new Error(`two agents share the ${field} ${dup}`);
}

/** The agent a session runs when none is named: the first one in the registry. */
export const DEFAULT_AGENT = AGENT_LIST[0]!.name;

/** The names an API body or the CLI may give. */
export const AgentChoice = z.enum(AGENT_LIST.map((a) => a.name) as [string, ...string[]]);

/** The agent as the running config has it: its models are config.json's `agents.<name>.models` when set, else its own. */
const configured = (agent: AgentProvider): AgentProvider => {
  const models = runtimeConfig().agents[agent.name]?.models;
  return models ? { ...agent, models } : agent;
};

/** The agent with this name, with the config's overrides. Throws when there is none. */
export const agentNamed = (name: string): AgentProvider => {
  const agent = AGENT_LIST.find((a) => a.name === name);
  if (!agent) throw new Error(`no agent named ${name}`);
  return configured(agent);
};

/** Every agent, with the config's overrides, in registry order. */
export const configuredAgents = (): AgentProvider[] => AGENT_LIST.map(configured);

/** The agent whose login is stored under this provider. One provider has one agent (AgentLogin.provider). */
export const agentForLogin = (provider: string): AgentProvider | undefined => {
  const agent = AGENT_LIST.find((a) => a.login.provider === provider);
  return agent && configured(agent);
};
