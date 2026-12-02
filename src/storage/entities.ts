// Row and input shapes (P1.2). Types come from the schemas, so there is one definition of each.
// Rows keep the database's snake_case names; nothing is mapped on the way out.
//
// Session states are the owner's four (P1.3, t484u). Message and machine states belong to P2.1.

import { randomBytes } from "node:crypto";
import { z } from "zod";

// The one place the secret format is written down: "ab_" and 32 random bytes in base64url (43 characters).
// Org API keys, CLI tokens and login codes all use it (P1.4 D4), so L1 below covers all three.
const KEY_BODY = "ab_[A-Za-z0-9_-]{43}";
export const ApiKey = z.string().regex(new RegExp(`^${KEY_BODY}$`));

// A Claude subscription token from `claude setup-token` (P3.3). The body is unanchored so the CLI can find it in output.
export const CLAUDE_TOKEN_BODY = "sk-ant-oat01-[\\w-]+";
export const ClaudeToken = z.string().regex(new RegExp(`^${CLAUDE_TOKEN_BODY}$`));
export const newSecret = () => `ab_${randomBytes(32).toString("base64url")}`;
const KEY_ANYWHERE = new RegExp(KEY_BODY);
const hasNoKey = (text: string) => !KEY_ANYWHERE.test(text);

export const timestamp = z.coerce.date().transform((d) => d.toISOString());

export const Org = z.object({ id: z.uuid(), name: z.string().min(1), created_at: timestamp });

export const Session = z.object({
  id: z.uuid(),
  org_id: z.uuid(),
  agent_version_id: z.uuid(),
  status: z.enum(["running", "idle", "stopped", "failed"]),
  harness_session_id: z.string().nullable(),
  machine_id: z.uuid().nullable(),
  last_seq: z.number().int(),
  created_at: timestamp,
});

/** Text a user sends. L1 (P1.2): it is stored and echoed into an event, so it may not carry an API key. */
export const MessageText = z.string().min(1).refine(hasNoKey, "message contains an API key");

export const Message = z.object({
  id: z.uuid(),
  session_id: z.uuid(),
  author: z.enum(["user", "agent"]),
  text: z.string(),
  state: z.enum(["pending", "running", "done", "failed"]),
  created_at: timestamp,
});

// P3.1: a machine row exists before its sandbox does ("creating"), and is kept after the sandbox is gone ("destroyed").
export const MachineState = z.enum(["creating", "running", "paused", "destroyed"]);

// The kinds are P1.3 D6's normalized set; the raw harness line rides along in `raw`.
export const EventKind = z.enum([
  "message", "tool_call", "tool_result", "turn_started", "turn_completed", "turn_failed", "session_status",
]);

export const AgentSummary = z.object({ name: z.string(), version: z.number().int(), version_id: z.string() });

// L1: an event must never carry a plain API key, in any field.
export const EventInput = z.object({
  message_id: z.uuid().nullable().default(null),
  kind: EventKind,
  payload: z.record(z.string(), z.unknown()),
  raw: z.string().nullable().default(null),
  log_end: z.number().int().nonnegative().nullable().default(null),
}).refine((e) => hasNoKey(JSON.stringify(e)), "event contains an API key");

export const Event = z.object({
  session_id: z.uuid(),
  seq: z.number().int(),
  message_id: z.uuid().nullable(),
  kind: EventKind,
  payload: z.record(z.string(), z.unknown()),
  raw: z.string().nullable(),
  created_at: timestamp,
});

export type EventKind = z.infer<typeof EventKind>;
export type Org = z.infer<typeof Org>;
export type Session = z.infer<typeof Session>;
export type Message = z.infer<typeof Message>;
export type EventInput = z.input<typeof EventInput>;
export type AgentSummary = z.infer<typeof AgentSummary>;
export type Event = z.infer<typeof Event>;
