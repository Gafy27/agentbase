// What a harness's sandbox is given instead of a model credential (P10.1 D5). Codex has no mapping until an OpenAI API key can be stored
// (P10.1 D6), so a bot on it is refused at creation (P17.1 D5) and its turns fail with that reason.

import type { ProxiedProvider } from "../credentials/credentials.ts";
import type { Harness } from "./spec.ts";

export const PROXIED: Record<Harness, { provider: ProxiedProvider; env: (proxyUrl: string, placeholder: string) => Record<string, string> } | null> = {
  "claude-code": {
    provider: "anthropic",
    env: (url, placeholder) => ({ ANTHROPIC_BASE_URL: url, CLAUDE_CODE_OAUTH_TOKEN: placeholder, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }),
  },
  codex: null,
};

/** Whether a harness can run a turn at all today. A bot is made only on a harness that can (P17.1 D5). */
export const harnessReady = (harness: Harness): boolean => PROXIED[harness] !== null;
