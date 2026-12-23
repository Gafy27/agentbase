// Approvals (P5.2). A headless turn's tool call that its policy does not allow is held by the approval hook in the sandbox
// (src/agent/approval-hook.ts, placed by placeApprovals) until a client answers or the hook's deadline passes. The pump stores each
// request the hook writes to the turn's mailbox (turns.ts). POST /agent-sessions/:id/approvals writes the answer into the sandbox, where the
// hook reads it. The deadline is the hook's: the mailbox line carries it, and the server keeps no timer of its own. The server refuses an
// answer once that deadline has passed, so an answer the hook has already denied is never written.
import { ApprovalBody, answerCommand, hookCommand } from "../../src/agent/approvals.ts";
import { HttpError, jsonBody } from "./http";
import { principalOf, userObject, type RouteContext } from "./access";
import { CLOUD_PROVIDERS } from "./drivers";
import { providerCall, requireKey } from "./machines";
import type { Settings } from "./settings";

/** The Claude Code settings that route a turn's tool calls the policy does not allow to the hook. Its timeout is the deadline plus the grace. */
export function approvalSettings(turn: string, allowed: readonly string[], settings: Settings): string {
  const command = { type: "command", command: hookCommand(allowed, turn, settings.APPROVAL_SECONDS), timeout: settings.APPROVAL_SECONDS + settings.APPROVAL_GRACE_SECONDS };
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [command] }] } });
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/**
 * POST /agent-sessions/:id/approvals: the client's answer to a tool call the hook holds. A request the session does not have is a 404.
 * A request that is closed (answered, its turn ended, or past its deadline) is a 409 and nothing is written.
 */
export async function answerApproval(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const body = await jsonBody(ctx.request, ApprovalBody);
  const user = userObject(ctx.env, userId);
  if (!(await user.sessionRow(userId, ctx.params.id))) throw new HttpError(404, "not found");
  // As the local server does: with no turn running there is nothing to answer, whichever request it names.
  if (!(await user.hasRunningTurn(userId, ctx.params.id))) throw new HttpError(409, "no turn of this session is running");
  const pending = await user.pendingApproval(userId, ctx.params.id, body.request);
  if (!pending) throw new HttpError(404, "not found");
  if (pending.answered || pending.turn_state !== "running" || pending.sandbox === null || nowSeconds() >= pending.deadline) {
    throw new HttpError(409, "this request is closed: it was answered, its turn ended, or its deadline passed");
  }
  const machine = await user.machine(userId, pending.machine_id);
  if (!machine) throw new HttpError(409, "the session's machine was deleted");
  const apiKey = await requireKey(ctx.env, user, userId, machine);
  const driver = CLOUD_PROVIDERS[machine.provider];
  await providerCall(driver, () => driver.run(apiKey, pending.sandbox!, answerCommand(body.request, body.decision), machine.timeout_minutes));
  await user.markAnswered(userId, body.request);
  return new Response(null, { status: 204 });
}
