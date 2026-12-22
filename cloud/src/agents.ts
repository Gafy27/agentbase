import { AGENT_CATALOG } from "../../src/agents/catalog.ts";
import type { AgentEntry } from "../../src/contract/agents.ts";

// The coding agents the Worker runs. Their names, labels, binaries, login providers, API-key flag and models come from the catalog both hosts
// read (src/agents/catalog.ts), so the CLI and the desktop app see the same agents in both modes. GET /agents returns them.
//
// `headless` is set for an agent that runs a turn (P4.1). loginFile is where the agent reads its login, relative to $HOME. How a session's
// policy maps to the agent's flags is the agent's own (src/agents/claude-code/policy.ts). An agent with `headless: null` runs no turns.
//
// `interactive` is set for an agent whose terminal session the cloud launches (src/session/launch.ts's cloud twin, interactive.ts). `dir` is
// the agent's folder in a session's config dir.

/** The login file each headless agent reads (relative to $HOME). Only an agent that runs turns has one. */
const HEADLESS_LOGIN: Record<string, { loginFile: string }> = {
  "claude-code": { loginFile: ".claude/.credentials.json" },
};

/** Per agent, what only the Worker needs on top of the catalog: its folder in a session's config dir, and whether its terminal runs here. */
const CLOUD_AGENT: Record<string, { dir: string; interactive: boolean }> = {
  "claude-code": { dir: "claude", interactive: true },
  codex: { dir: "codex", interactive: false },
  grok: { dir: "grok", interactive: false },
};

/** The agents, from the catalog both hosts read (src/agents/catalog.ts). `headless` is set for an agent that runs turns here. */
export const AGENTS = AGENT_CATALOG.map((agent) => ({
  ...agent,
  dir: CLOUD_AGENT[agent.name]?.dir ?? agent.name,
  interactive: CLOUD_AGENT[agent.name]?.interactive ?? false,
  headless: HEADLESS_LOGIN[agent.name] ?? null,
})) as ReadonlyArray<
  (typeof AGENT_CATALOG)[number] & { dir: string; interactive: boolean; headless: { loginFile: string } | null }
>;

export type Agent = (typeof AGENTS)[number];
export type HeadlessAgent = Agent & { headless: { loginFile: string } };

/** The names of the agents that run turns, for a session's agent field. */
export const HEADLESS_AGENT_NAMES = AGENTS.filter((agent) => agent.headless !== null).map((agent) => agent.name) as [string, ...string[]];

/** The agent a session names when it names none. */
export const DEFAULT_AGENT = "claude-code";

/** The agent named, whatever it runs. Null for an unknown agent. */
export function agentNamed(name: string): Agent | null {
  return AGENTS.find((entry) => entry.name === name) ?? null;
}

/** The agent named, if it runs turns. Null for an unknown agent and for one that runs interactive sessions only. */
export function headlessAgent(name: string): HeadlessAgent | null {
  const agent = agentNamed(name);
  return agent?.headless ? (agent as HeadlessAgent) : null;
}

/** The agent named, if the cloud launches its terminal session. Null for any other. */
export function interactiveAgent(name: string): Agent | null {
  const agent = agentNamed(name);
  return agent?.interactive ? agent : null;
}

/** GET /agents: the registry, as the local API lists it: name, label, binary, login provider, whether an API key may stand in, and models. */
export async function listAgents(): Promise<AgentEntry[]> {
  return AGENTS.map(({ name, label, binary, provider, apiKey, models }) => ({ name, label, binary, provider, apiKey, models: [...models] }));
}
