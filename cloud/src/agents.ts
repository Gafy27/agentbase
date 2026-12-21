// The coding agents, one row each. The names, labels, binaries and login providers match the local registry (src/agents/registry.ts),
// so the CLI and the desktop app see the same agents in both modes. GET /agents returns this table.
//
// `headless` is set for an agent that runs a turn (P4.1). loginFile is where the agent reads its login, relative to $HOME. How a session's
// policy maps to the agent's flags is the agent's own (src/agents/claude-code/policy.ts). An agent with `headless: null` runs interactive
// sessions only, which the cloud does not run yet.
//
// `interactive` is set for an agent whose terminal session the cloud launches (src/launch.ts writes that launch). `dir` is the agent's
// folder in a session's config dir, and `models` the models it runs (src/agents/claude-code/index.ts, which the local server reads).

/** Claude Code's login file, as the local server names it (src/agents/claude-code/login.ts CREDENTIALS_FILE). */
const CLAUDE_LOGIN_FILE = ".credentials.json";

export const AGENTS = [
  {
    name: "claude-code",
    label: "Claude Code",
    binary: "claude",
    provider: "anthropic",
    dir: "claude",
    interactive: true,
    models: [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    ],
    headless: { loginFile: CLAUDE_LOGIN_FILE },
  },
  { name: "codex", label: "Codex", binary: "codex", provider: "openai", dir: "codex", interactive: false, models: [], headless: null },
  { name: "grok", label: "Grok", binary: "grok", provider: "xai", dir: "grok", interactive: false, models: [], headless: null },
] as const;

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

/** GET /agents: the registry, as the local API lists it. */
export async function listAgents(): Promise<Response> {
  return Response.json(AGENTS);
}
