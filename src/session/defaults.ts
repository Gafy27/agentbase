// The permissions a turn runs with (P14.1 D2). A bot has no instructions (P17.1 D6): its harness runs on its own defaults, and the only
// text agentbase adds to the system prompt is the memory snapshot (P17.2 D4). The model is the bot's, or the default row (P14.1 D11).

import type { HarnessSpec } from "../harness/spec.ts";

/** Reads and search, and a shell. Edits go through the harness's own accept-edits mode (P3.2). */
const DEFAULT_ALLOWED = ["read", "grep", "glob", "bash"];

export const DEFAULT_PERMISSIONS: HarnessSpec["permissions"] = {
  allow: DEFAULT_ALLOWED.map((tool) => ({ tool, match: null })),
  deny: [],
};
