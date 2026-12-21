// The agents as both hosts list them (GET /agents): name, label, CLI binary, login provider, whether an API key may stand in for a login, and
// the models. The local registry (src/agents/registry.ts) and the Worker (cloud/src/agents.ts) read this one list. Host-free.

import { CLAUDE_MODELS, CODEX_MODELS, GROK_MODELS, type AgentModel } from "./models.ts";
import { CLAUDE_CODE, CODEX, GROK } from "./login-shapes.ts";

export interface AgentCatalogEntry {
  name: string;
  label: string;
  binary: string;
  provider: string;
  apiKey: boolean;
  /** The variable the agent reads its home from (its registry entry, src/agents/<name>/index.ts home.env). A service ADE unsets it before it starts the agent. */
  homeEnv: string;
  models: readonly AgentModel[];
}

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = [
  { name: CLAUDE_CODE.name, label: "Claude Code", binary: "claude", provider: CLAUDE_CODE.login.provider, apiKey: false, homeEnv: "CLAUDE_CONFIG_DIR", models: CLAUDE_MODELS },
  { name: CODEX.name, label: "Codex", binary: "codex", provider: CODEX.login.provider, apiKey: true, homeEnv: "CODEX_HOME", models: CODEX_MODELS },
  { name: GROK.name, label: "Grok", binary: "grok", provider: GROK.login.provider, apiKey: false, homeEnv: "GROK_HOME", models: GROK_MODELS },
];
