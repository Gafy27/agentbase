// The coding agents, one row each. The names, labels, binaries and login providers match the local registry (src/agents/registry.ts),
// so the CLI and the desktop app see the same agents in both modes. GET /agents returns this table.

export const AGENTS = [
  { name: "claude-code", label: "Claude Code", binary: "claude", provider: "anthropic" },
  { name: "codex", label: "Codex", binary: "codex", provider: "openai" },
  { name: "grok", label: "Grok", binary: "grok", provider: "xai" },
] as const;

/** GET /agents: the registry, as the local API lists it. */
export async function listAgents(): Promise<Response> {
  return Response.json(AGENTS);
}
