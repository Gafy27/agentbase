import { NATIVE_DIR } from "../claude/native.ts";
// The harnesses a bot can run on (P3.2, P17.1 D5), and the part of a turn's harness setup an adapter reads (P3.2). The turn queue checks
// the stored bot with these schemas, so an adapter never sees a field it does not use.

import { z } from "zod";
import type { PermissionMode } from "../agent/approvals.ts";

export const HARNESSES = ["claude-code", "codex"] as const;
export const HarnessName = z.enum(HARNESSES);
export type Harness = z.infer<typeof HarnessName>;

const Rule = z.object({ tool: z.string(), match: z.string().nullable() });

export const HarnessSpec = z.object({
  run: z.object({ harness: HarnessName, model: z.object({ id: z.string() }) }),
  instructions: z.array(z.object({ content: z.object({ text: z.string() }) })),
  mcp_servers: z.array(z.object({ name: z.string(), url: z.string(), headers: z.record(z.string(), z.string()) })),
  permissions: z.object({ allow: z.array(Rule), deny: z.array(Rule) }),
});
export type HarnessSpec = z.infer<typeof HarnessSpec>;

/** Where a harness keeps its config and session files. Resume reads them, so they must outlive the process. */
/** Claude Code's config directory is the native one, where its sandbox login is placed (src/claude/native.ts). Codex keeps its own. */
export const harnessHome = (harness: Harness) => harness === "claude-code" ? NATIVE_DIR : `"$HOME/.agentbase/${harness}"`;

export const instructionText = (spec: HarnessSpec) => spec.instructions.map((i) => i.content.text).join("\n\n");

/**
 * P18.1 D4: one launch of a harness. A turn has a prompt and may resume a conversation. An interactive session has no prompt; it
 * names its conversation, new or resumed. A union, so a turn cannot be built without a prompt and an interactive launch cannot carry one.
 */
export type Launch =
  | { mode: "turn"; prompt: string; resumeId: string | null }
  /**
   * P21.3: one headless run whose prompt is read from `promptFile` (a shell word), not passed on the command line. Claude Code only.
   * `configDir` is the shell word for the directory this session's login is in (src/claude/native.ts NATIVE_DIR).
   */
  | {
      mode: "headless"; promptFile: string; harnessSession: HarnessSession; configDir: string;
      /** P21.4: what the session may do without asking, and the hook that asks for the rest (null when the policy asks nothing). */
      policy: PermissionMode; approval: { command: string; timeoutSeconds: number } | null;
    }
  | { mode: "interactive"; harnessSession: HarnessSession; configDir: string };

/** The conversation a launch runs in: its id, and whether it resumes an existing conversation rather than starting one. */
export interface HarnessSession { id: string; resume: boolean }
