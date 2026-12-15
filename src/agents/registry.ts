// Every agent provider the app runs (src/agents/agent.ts). Adding one is a folder under src/agents/ and one line here. Everything else reads
// agents through this file, so no other code names one.

import type { AgentProvider } from "./agent.ts";
import { claudeCode } from "./claude-code/index.ts";
import { codex } from "./codex/index.ts";
import { grok } from "./grok/index.ts";
import { z } from "zod";

export const AGENT_LIST: readonly AgentProvider[] = [claudeCode, codex, grok];

// One name and one login provider per agent: a second agent with either would make the lookups below ambiguous, so it fails at load.
for (const field of ["name", "binary", "dir"] as const) {
  const values = AGENT_LIST.map((a) => a[field]);
  const dup = values.find((v, i) => values.indexOf(v) !== i);
  if (dup !== undefined) throw new Error(`two agents share ${field} ${dup}`);
}
{
  const providers = AGENT_LIST.map((a) => a.login.provider);
  const dup = providers.find((v, i) => providers.indexOf(v) !== i);
  if (dup !== undefined) throw new Error(`two agents share the login provider ${dup}`);
}

/** The names an API body or the CLI may give. */
export const AgentChoice = z.enum(AGENT_LIST.map((a) => a.name) as [string, ...string[]]);

/** The agent with this name. Throws when there is none. */
export const agentNamed = (name: string): AgentProvider => {
  const agent = AGENT_LIST.find((a) => a.name === name);
  if (!agent) throw new Error(`no agent named ${name}`);
  return agent;
};

/** The agent whose login is stored under this provider. One provider has one agent (AgentLogin.provider). */
export const agentForLogin = (provider: string): AgentProvider | undefined => AGENT_LIST.find((a) => a.login.provider === provider);

export const AGENTS: Record<string, AgentProvider> = Object.fromEntries(AGENT_LIST.map((a) => [a.name, a]));
