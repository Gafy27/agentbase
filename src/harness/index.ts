import type { Harness } from "../agent-spec/index.ts";
import type { HarnessAdapter } from "../worker/ports.ts";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";

export const harnessAdapters: Record<Harness, HarnessAdapter> = { "claude-code": claudeCode, codex };
export { harnessIssues } from "./issues.ts";
export { HarnessSpec } from "./spec.ts";
