// The agents as both hosts list them (GET /agents): name, label, CLI binary, login provider, whether an API key may stand in for a login, and
// the models. The local registry (src/agents/registry.ts) and the Worker (cloud/src/agents.ts) read this one list. Host-free.

import { CLAUDE_MODELS, CODEX_MODELS, GROK_MODELS, type AgentModel } from "./models.ts";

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
  { name: "claude-code", label: "Claude Code", binary: "claude", provider: "anthropic", apiKey: false, homeEnv: "CLAUDE_CONFIG_DIR", models: CLAUDE_MODELS },
  { name: "codex", label: "Codex", binary: "codex", provider: "openai", apiKey: true, homeEnv: "CODEX_HOME", models: CODEX_MODELS },
  { name: "grok", label: "Grok", binary: "grok", provider: "xai", apiKey: false, homeEnv: "GROK_HOME", models: GROK_MODELS },
];
