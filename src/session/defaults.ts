// The permissions a turn runs with. A bot has no instructions: its agent runs on its own defaults, and the only
// text agentbase adds to the system prompt is the memory snapshot. The model is the bot's, or the default row.

import type { HarnessSpec } from "../agents/agent.ts";

/** Reads and search, and a shell. Edits go through the agent's own accept-edits mode. */
const DEFAULT_ALLOWED = ["read", "grep", "glob", "bash"];

export const DEFAULT_PERMISSIONS: HarnessSpec["permissions"] = {
  allow: DEFAULT_ALLOWED.map((tool) => ({ tool, match: null })),
  deny: [],
};
