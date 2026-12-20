// What a session's policy means for Claude Code: its permission mode, and the tools it runs without a round trip to the client. A leaf
// module: the Worker imports it, so it imports nothing that needs a Node built-in (index.ts holds the launcher).

import { z } from "zod";
import { PermissionMode } from "../../agent/approvals.ts";

/** The `--permission-mode` values Claude Code takes. */
export const ClaudeMode = z.enum(["default", "acceptEdits", "bypassPermissions"]);
export type ClaudeMode = z.infer<typeof ClaudeMode>;
const { ask, edits, all } = PermissionMode.enum;
export const CLAUDE_MODE: Record<PermissionMode, ClaudeMode> = {
  [ask]: ClaudeMode.enum.default,
  [edits]: ClaudeMode.enum.acceptEdits,
  [all]: ClaudeMode.enum.bypassPermissions,
};

/** Claude Code's tool names that a policy runs without a round trip. `all` runs everything, so it has none (null: no hook). */
const READ_TOOLS = ["Read", "Grep", "Glob", "LS"] as const;
const EDIT_TOOLS = ["Edit", "MultiEdit", "Write", "NotebookEdit"] as const;
const ALLOWED_WITHOUT_ASKING: Record<PermissionMode, readonly string[] | null> = {
  [ask]: READ_TOOLS,
  [edits]: [...READ_TOOLS, ...EDIT_TOOLS],
  [all]: null,
};

export const allowedWithoutAsking = (policy: PermissionMode): readonly string[] | null => ALLOWED_WITHOUT_ASKING[policy];
