// Which harnesses a sandbox can log in to (P10.1 D5, D6). A Claude Code sandbox gets the person's Claude login, or the org's key,
// copied in (src/claude/native.ts). Codex has no login mapping until an OpenAI key can be stored, so a bot on it is refused at
// creation (P17.1 D5) and its turns fail with that reason.

import type { Harness } from "./spec.ts";

/** The provider a harness's model login is for. Codex has none yet. */
export const LOGIN_PROVIDER: Partial<Record<Harness, "anthropic">> = { "claude-code": "anthropic" };

/** Whether a harness can run a turn at all today. A bot is made only on a harness that can (P17.1 D5). */
export const harnessReady = (harness: Harness): boolean => LOGIN_PROVIDER[harness] !== undefined;
