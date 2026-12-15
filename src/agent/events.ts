// The vocabulary of agent sessions (P21.3). Every event kind, stop reason, tool kind and turn state is a zod enum written once here. The
// server stores and streams these events, and the ACP adapter reads them, so both import this file and nothing else spells them out.

import { z } from "zod";

export const EventKind = z.enum(["status", "text", "thinking", "tool_start", "tool_end", "plan", "approval_request", "turn_end", "error"]);
export type EventKind = z.infer<typeof EventKind>;

/** Why a turn ended, as an ACP stop reason. `cancelled` is written by the server when the client cancels. */
export const StopReason = z.enum(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]);
export type StopReason = z.infer<typeof StopReason>;

/** ACP's tool kinds. A tool the mapping in src/agents/claude-code/stream.ts does not name is `other`. */
export const ToolKind = z.enum(["read", "edit", "execute", "search", "fetch", "other"]);
export type ToolKind = z.infer<typeof ToolKind>;
export const ToolStatus = z.enum(["completed", "failed"]);

/** `running` until the turn's process has ended (or its end is stored), then one of the others. */
export const TurnState = z.enum(["running", "done", "cancelled", "failed"]);
export type TurnState = z.infer<typeof TurnState>;

/** The status values the server writes itself. the agent's own status lines carry their own text. */
export const RunStatus = z.enum(["started", "provider_unreachable", "provider_back"]);

/** The error codes the server writes itself. An error from the agent carries the code it gave. */
export const ErrorCode = z.enum(["sandbox_gone", "exited", "turn_failed"]);

const Seq = z.number().int();

/** A file edit's before and after, so a client can show the change. */
export const Diff = z.object({ path: z.string(), oldText: z.string(), newText: z.string() });
export const PlanEntry = z.object({ content: z.string(), status: z.string() });

/** What each kind of event carries, as the server stores it. The stored row adds its id. */
export const NewEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal(EventKind.enum.status), status: z.string().min(1) }),
  z.object({ kind: z.literal(EventKind.enum.text), text: z.string() }),
  z.object({ kind: z.literal(EventKind.enum.thinking), text: z.string() }),
  z.object({ kind: z.literal(EventKind.enum.tool_start), tool_id: z.string(), name: z.string(), tool_kind: ToolKind, input: z.unknown(), diff: Diff.optional() }),
  z.object({ kind: z.literal(EventKind.enum.tool_end), tool_id: z.string(), status: ToolStatus, output: z.string() }),
  z.object({ kind: z.literal(EventKind.enum.plan), entries: z.array(PlanEntry) }),
  /** A tool call the hook holds for the client (P21.4). `request` is the id the answer names. */
  z.object({ kind: z.literal(EventKind.enum.approval_request), request: z.string().min(1), tool: z.string(), tool_kind: ToolKind, input: z.unknown() }),
  z.object({ kind: z.literal(EventKind.enum.turn_end), reason: StopReason }),
  z.object({ kind: z.literal(EventKind.enum.error), code: z.string().min(1), message: z.string() }),
]);
export type NewEvent = z.infer<typeof NewEvent>;

/** One stored event: its id (ascending per database, so a stream resumes from the last id it sent) and its payload. */
export const StoredEvent = z.intersection(z.object({ id: Seq }), NewEvent);
export type StoredEvent = z.infer<typeof StoredEvent>;
