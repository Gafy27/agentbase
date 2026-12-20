// The coding agents, one row each. The names, labels, binaries and login providers match the local registry (src/agents/registry.ts),
// so the CLI and the desktop app see the same agents in both modes. GET /agents returns this table.
//
// `headless` is set for an agent that runs a turn (P4.1). loginFile is where the agent reads its login, relative to $HOME. modes maps a
// session's policy to the agent's permission flag; a policy with no entry is refused. An agent with `headless: null` runs interactive
// sessions only, which the cloud does not run yet.

export const AGENTS = [
  {
    name: "claude-code",
    label: "Claude Code",
    binary: "claude",
    provider: "anthropic",
    headless: { loginFile: ".claude/.credentials.json", modes: { all: "bypassPermissions" } },
  },
  { name: "codex", label: "Codex", binary: "codex", provider: "openai", headless: null },
  { name: "grok", label: "Grok", binary: "grok", provider: "xai", headless: null },
] as const;

export type Agent = (typeof AGENTS)[number];
export type HeadlessAgent = Agent & { headless: { loginFile: string; modes: Record<string, string> } };

/** The names of the agents that run turns, for a session's agent field. */
export const HEADLESS_AGENT_NAMES = AGENTS.filter((agent) => agent.headless !== null).map((agent) => agent.name) as [string, ...string[]];

/** The agent named, if it runs turns. Null for an unknown agent and for one that runs interactive sessions only. */
export function headlessAgent(name: string): HeadlessAgent | null {
  const agent = AGENTS.find((entry) => entry.name === name);
  return agent?.headless ? (agent as HeadlessAgent) : null;
}

/** GET /agents: the registry, as the local API lists it. */
export async function listAgents(): Promise<Response> {
  return Response.json(AGENTS);
}
