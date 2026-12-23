// The models each agent runs, and the catalog of agents both hosts list (GET /agents). Host-free: the Worker imports this file, so it
// holds plain data only. Each agent's own folder (src/agents/<name>/index.ts) reads its models from here.

export interface AgentModel {
  id: string;
  name: string;
}

export const CLAUDE_MODELS: readonly AgentModel[] = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
];

// The models the local Codex lists as selectable, in its own order (its models cache).
export const CODEX_MODELS: readonly AgentModel[] = [
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
  { id: "gpt-6-astra", name: "GPT-6 Astra" },
  { id: "gpt-6-sol", name: "GPT-6 Sol" },
  { id: "gpt-6-luna", name: "GPT-6 Luna" },
];

// The Grok models `grok models` lists (2.0.21), its default first. Other models it lists come from the account's plan, so none is offered.
export const GROK_MODELS: readonly AgentModel[] = [
  { id: "grok-4.7", name: "Grok 4.7" },
  { id: "grok-4.6", name: "Grok 4.6" },
  { id: "grok-4.5", name: "Grok 4.5" },
];
