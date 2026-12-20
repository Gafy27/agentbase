// The agents as both hosts list them (GET /agents): name, label, CLI binary, login provider, whether an API key may stand in for a login, and
// the models. The local registry (src/agents/registry.ts) and the Worker (cloud/src/agents.ts) read this one list. Host-free.

import { CLAUDE_MODELS, CODEX_MODELS, GROK_MODELS, type AgentModel } from "./models.ts";

export interface AgentCatalogEntry {
  name: string;
  label: string;
  binary: string;
  provider: string;
  apiKey: boolean;
  models: readonly AgentModel[];
}

export const AGENT_CATALOG: readonly AgentCatalogEntry[] = [
  { name: "claude-code", label: "Claude Code", binary: "claude", provider: "anthropic", apiKey: false, models: CLAUDE_MODELS },
  { name: "codex", label: "Codex", binary: "codex", provider: "openai", apiKey: true, models: CODEX_MODELS },
  { name: "grok", label: "Grok", binary: "grok", provider: "xai", apiKey: false, models: GROK_MODELS },
];
