import { AGENT_CATALOG } from "../../src/agents/catalog.ts";
import type { AgentEntry } from "../../src/contract/agents.ts";

// The coding agents the Worker runs. Their names, labels, binaries, login providers, API-key flag and models come from the catalog both hosts
// read (src/agents/catalog.ts), so the CLI and the desktop app see the same agents in both modes. GET /agents returns them.
//
// `headless` is set for an agent that runs a turn (P4.1). loginFile is where the agent reads its login, relative to $HOME. How a session's
// policy maps to the agent's flags is the agent's own (src/agents/claude-code/policy.ts). An agent with `headless: null` runs interactive
// sessions only, which the cloud does not run yet.

/** The login file each headless agent reads (relative to $HOME). Only an agent that runs turns has one. */
const HEADLESS_LOGIN: Record<string, { loginFile: string }> = {
  "claude-code": { loginFile: ".claude/.credentials.json" },
};

/** The agents, from the catalog both hosts read (src/agents/catalog.ts). `headless` is set for an agent that runs turns here. */
export const AGENTS = AGENT_CATALOG.map((agent) => ({ ...agent, headless: HEADLESS_LOGIN[agent.name] ?? null })) as ReadonlyArray<
  (typeof AGENT_CATALOG)[number] & { headless: { loginFile: string } | null }
>;

export type Agent = (typeof AGENTS)[number];
export type HeadlessAgent = Agent & { headless: { loginFile: string } };

/** The names of the agents that run turns, for a session's agent field. */
export const HEADLESS_AGENT_NAMES = AGENTS.filter((agent) => agent.headless !== null).map((agent) => agent.name) as [string, ...string[]];

/** The agent named, if it runs turns. Null for an unknown agent and for one that runs interactive sessions only. */
export function headlessAgent(name: string): HeadlessAgent | null {
  const agent = AGENTS.find((entry) => entry.name === name);
  return agent?.headless ? (agent as HeadlessAgent) : null;
}

/** GET /agents: the registry, as the local API lists it: name, label, binary, login provider, whether an API key may stand in, and models. */
export async function listAgents(): Promise<AgentEntry[]> {
  return AGENTS.map(({ name, label, binary, provider, apiKey, models }) => ({ name, label, binary, provider, apiKey, models: [...models] }));
}
