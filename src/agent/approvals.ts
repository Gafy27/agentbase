// Approvals: the permission policy of an agent session, and the round trip a headless turn makes for each tool call it may not run
// alone. The hook (approval-hook.ts, placed in the sandbox as approval-hook.sh) appends each request to the turn's mailbox and waits for an answer file. The server
// polls the mailbox (src/agent/turns.ts), the adapter asks the client, and the server writes the answer by write-then-rename. No answer
// by the deadline is a deny. The sandbox is the boundary, not the hook: an answer file written by the agent itself is accepted.

import { z } from "zod";
import { placeFile } from "../agents/files.ts";
import { quote } from "../sandbox/shell.ts";
import { APPROVAL_HOOK } from "./approval-hook.ts";

/** What a session may do: `ask` reads; `edits` also edits files; `all` runs everything (the agent's bypass mode, sandboxes only). */
export const PermissionMode = z.enum(["ask", "edits", "all"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

export const Decision = z.enum(["allow", "deny"]);
export type Decision = z.infer<typeof Decision>;

/** A request id: 8 random bytes in hex. It names the mailbox line and the answer file, so it is checked before it reaches a shell. */
export const RequestId = z.string().regex(/^[0-9a-f]{16}$/, "a request id is 16 lowercase hex digits");

/** One line of a turn's mailbox, as the hook writes it. deadline is epoch seconds: the hook denies at that time, and so does the server. */
export const MailboxLine = z.object({ id: RequestId, tool: z.string().min(1), input: z.unknown(), deadline: z.number().int() });

/** A line of JSON, or undefined when it is not JSON. Used for the mailbox, which the hook writes line by line. */
export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** The body of an answer, as the adapter sends it. */
export const ApprovalBody = z.strictObject({ request: RequestId, decision: Decision });

/** Where the hook and its files live in the sandbox. Absolute, so the pump's reads reach them as they reach the log (src/agent/turns.ts). */
export const APPROVALS_DIR = "/tmp/agentbase/approvals";
const HOOK = `${APPROVALS_DIR}/approval-hook.sh`;

export const mailboxOf = (turn: string) => `${APPROVALS_DIR}/${turn}.req.jsonl`;
const answerFile = (request: string) => `${APPROVALS_DIR}/${request}.ans.json`;

/** The shell command that makes the mailbox and places the hook. The hook is the same for every turn, so it is written each time. */
export const placeApprovals = (turn: string): string =>
  [`mkdir -p ${APPROVALS_DIR}`, `: >> ${quote(mailboxOf(turn))}`, placeFile(APPROVALS_DIR, "approval-hook.sh", APPROVAL_HOOK)].join(" && ");

/**
 * The approval hook command of one turn. `allowed` is the tools the agent's policy runs without a round trip (its headless run, in
 * src/agents/agent.ts). If the hook itself fails, the call is blocked (exit 2): a hook that cannot answer must not let a call through.
 */
export const hookCommand = (allowed: readonly string[], turn: string, timeoutSeconds: number): string =>
  `sh ${HOOK} ${APPROVALS_DIR} ${turn} ${quote(allowed.join(" "))} ${timeoutSeconds} || exit 2`;

/** The command that writes one answer. The file is written under a temporary name and renamed, so the hook never reads half of it. */
export const answerCommand = (request: string, decision: Decision): string =>
  `${placeFile(APPROVALS_DIR, `${request}.ans.json.tmp`, JSON.stringify({ decision }))} && mv ${quote(`${answerFile(request)}.tmp`)} ${quote(answerFile(request))}`;
