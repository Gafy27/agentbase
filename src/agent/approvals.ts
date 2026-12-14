// Approvals (P21.4): the permission policy of an agent session, and the round trip a headless turn makes for each tool call it may not run
// alone. The hook (approval-hook.sh, in the sandbox) appends each request to the turn's mailbox and waits for an answer file. The server
// polls the mailbox (src/agent/turns.ts), the adapter asks the client, and the server writes the answer by write-then-rename. No answer
// by the deadline is a deny. The sandbox is the boundary, not the hook: an answer file written by the agent itself is accepted.

import { readFileSync } from "node:fs";
import { z } from "zod";
import { writeFile } from "../claude/native.ts";
import { quote } from "../sandbox/adapter.ts";

/** What a session may do: `ask` reads; `edits` also edits files; `all` runs everything (Claude Code's bypass mode, sandboxes only). */
export const PermissionMode = z.enum(["ask", "edits", "all"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

/** The `--permission-mode` values Claude Code takes. */
export const ClaudeMode = z.enum(["default", "acceptEdits", "bypassPermissions"]);
export type ClaudeMode = z.infer<typeof ClaudeMode>;

const { ask, edits, all } = PermissionMode.enum;
export const CLAUDE_MODE: Record<PermissionMode, ClaudeMode> = {
  [ask]: ClaudeMode.enum.default,
  [edits]: ClaudeMode.enum.acceptEdits,
  [all]: ClaudeMode.enum.bypassPermissions,
};

export const ReadTool = z.enum(["Read", "Grep", "Glob", "LS"]);
export const EditTool = z.enum(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** The tools a policy runs without a round trip. `null` for `all`: bypass mode asks nothing, so no hook is installed. */
export const ALLOWED_WITHOUT_ASKING: Record<PermissionMode, readonly string[] | null> = {
  [ask]: ReadTool.options,
  [edits]: [...ReadTool.options, ...EditTool.options],
  [all]: null,
};
export const allowedWithoutAsking = (policy: PermissionMode): readonly string[] | null => ALLOWED_WITHOUT_ASKING[policy];
/** Whether a policy sends any call to the client. `all` does not, so its turns have no hook and no mailbox. */
export const asksClient = (policy: PermissionMode): boolean => allowedWithoutAsking(policy) !== null;

export const Decision = z.enum(["allow", "deny"]);
export type Decision = z.infer<typeof Decision>;

/** A request id: 8 random bytes in hex. It names the mailbox line and the answer file, so it is checked before it reaches a shell. */
export const RequestId = z.string().regex(/^[0-9a-f]{16}$/, "a request id is 16 lowercase hex digits");

/** One line of a turn's mailbox, as the hook writes it. */
export const MailboxLine = z.object({ id: RequestId, tool: z.string().min(1), input: z.unknown() });

/** The body of an answer, as the adapter sends it. */
export const ApprovalBody = z.strictObject({ request: RequestId, decision: Decision });

/** Where the hook and its files live in the sandbox. Absolute, so the pump's reads reach them as they reach the log (src/agent/turns.ts). */
export const APPROVALS_DIR = "/tmp/agentbase/approvals";
const HOOK = `${APPROVALS_DIR}/approval-hook.sh`;
const HOOK_SOURCE = readFileSync(new URL("./approval-hook.sh", import.meta.url), "utf8");

export const mailboxOf = (turn: string) => `${APPROVALS_DIR}/${turn}.req.jsonl`;
const answerFile = (request: string) => `${APPROVALS_DIR}/${request}.ans.json`;

/** The shell command that makes the mailbox and places the hook. The hook is the same for every turn, so it is written each time. */
export const placeApprovals = (turn: string): string =>
  [`mkdir -p ${APPROVALS_DIR}`, `: >> ${quote(mailboxOf(turn))}`, writeFile(APPROVALS_DIR, "approval-hook.sh", HOOK_SOURCE)].join(" && ");

/**
 * The PreToolUse command of one turn. If the hook itself fails, the call is blocked (exit 2): a hook that cannot answer must not let a
 * call through. Claude Code reads the decision from the hook's stdout.
 */
export const hookCommand = (policy: PermissionMode, turn: string, timeoutSeconds: number): string =>
  `sh ${HOOK} ${APPROVALS_DIR} ${turn} ${quote((allowedWithoutAsking(policy) ?? []).join(" "))} ${timeoutSeconds} || exit 2`;

/** The command that writes one answer. The file is written under a temporary name and renamed, so the hook never reads half of it. */
export const answerCommand = (request: string, decision: Decision): string =>
  `${writeFile(APPROVALS_DIR, `${request}.ans.json.tmp`, JSON.stringify({ decision }))} && mv ${quote(`${answerFile(request)}.tmp`)} ${quote(answerFile(request))}`;
