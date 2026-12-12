// Row and input shapes (P1.2). Types come from the schemas, so there is one definition of each.
// Rows keep the database's snake_case names; nothing is mapped on the way out.
//
// Session states are the owner's four (P1.3, t484u). Message and machine states belong to P2.1.

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { ConnectionName, PROVIDERS, SandboxId } from "../sandbox/record.ts";
import { HARNESSES } from "../harness/spec.ts";

// A connector is named by its registry name (P15.2 D7): the storage layer does not know which connectors exist.
export const ConnectorName = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
/** The access a connection allows, chosen when it is connected. A token is never minted above it. */
export const ConnectionAccess = z.enum(["read", "write"]);
export type ConnectionAccess = z.output<typeof ConnectionAccess>;
import { ModelProvider } from "../credentials/credentials.ts";

// The one place the secret format is written down: "ab_" and 32 random bytes in base64url (43 characters).
// Org API keys, CLI tokens and login codes all use it (P1.4 D4), so L1 below covers all three.
const KEY_BODY = "ab_[A-Za-z0-9_-]{43}";
export const ApiKey = z.string().regex(new RegExp(`^${KEY_BODY}$`));

// A Claude subscription token from `claude setup-token` (P3.3). The body is unanchored so the CLI can find it in output.
export const CLAUDE_TOKEN_BODY = "sk-ant-oat01-[\\w-]+";
export const ClaudeToken = z.string().regex(new RegExp(`^${CLAUDE_TOKEN_BODY}$`));
export const newSecret = () => `ab_${randomBytes(32).toString("base64url")}`;

// P10.1 D3: the placeholder a sandbox holds instead of a model credential. Same shape under its own prefix, and kept out of events too.
const PLACEHOLDER_BODY = "abm_[A-Za-z0-9_-]{43}";
export const Placeholder = z.string().regex(new RegExp(`^${PLACEHOLDER_BODY}$`));
export const newPlaceholder = () => `abm_${randomBytes(32).toString("base64url")}`;
const KEY_ANYWHERE = new RegExp(`${KEY_BODY}|${PLACEHOLDER_BODY}`);
const hasNoKey = (text: string) => !KEY_ANYWHERE.test(text);
/** A key or placeholder a harness printed (`env`, a git URL) is masked before its line is stored, so one line never stalls a turn. */
export const maskKeys = (text: string) => text.replace(new RegExp(KEY_ANYWHERE, "g"), "[redacted]");

export const timestamp = z.coerce.date().transform((d) => d.toISOString());

export const Org = z.object({ id: z.uuid(), name: z.string().min(1), created_at: timestamp });

// P14.1 D1, D3, D11: the session's model and sandbox are set when it is made. `provider` and `connection` are null for a session on a
// named sandbox, whose record holds them. P17.1 D4: a bot's session names its bot.
export const Session = z.object({
  id: z.uuid(),
  org_id: z.uuid(),
  bot_id: z.uuid().nullable(),
  model: z.string(),
  provider: z.enum(PROVIDERS).nullable(),
  connection: ConnectionName.nullable(),
  status: z.enum(["running", "idle", "stopped", "failed"]),
  harness_session_id: z.string().nullable(),
  machine_id: z.uuid().nullable(),
  last_seq: z.number().int(),
  user_id: z.uuid().nullable(),
  created_at: timestamp,
});

/** P14.1 D11: a model a session may use. `default` is the one a session gets when it names none. */
export const ModelView = z.object({ id: z.string(), harness: z.enum(HARNESSES), label: z.string(), default: z.boolean() });

// P1.4 D1: the username is the email, trimmed and lower-cased.
export const Email = z.string().trim().toLowerCase().pipe(z.email({ error: "enter a valid email address" }));

// P9.1 D2: the three roles, fixed. Owners hold everything an admin holds.
export const Role = z.enum(["owner", "admin", "member"]);
export type Role = z.infer<typeof Role>;

// P9.1 D4: a key's lifetime in days. The default is 90 and the longest allowed is 365 (boat's maximum).
export const DEFAULT_KEY_DAYS = 90;
export const KeyDays = z.number().int().min(1).max(365);

// P9.1 views: what the API shows for keys, members, invites, the audit log and model keys. Never a secret.
export const KeyView = z.object({
  id: z.uuid(), prefix: z.string(), created_at: timestamp, expires_at: timestamp,
  last_used_at: timestamp.nullable(), revoked_at: timestamp.nullable(),
});
export const MemberView = z.object({ user_id: z.uuid(), email: z.string(), role: Role, joined_at: timestamp });
export const InviteView = z.object({
  id: z.uuid(), role: Role, email: z.string().nullable(), note: z.string().nullable(), expires_at: timestamp,
  status: z.enum(["active", "redeemed", "revoked", "expired"]), created_at: timestamp,
});
export const AuditView = z.object({
  id: z.uuid(), actor: z.uuid().nullable(), action: z.string(), target: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()), created_at: timestamp,
});
export const ModelKeyView = z.object({ provider: ModelProvider, created_at: timestamp, updated_at: timestamp });

/** What the API shows for a connection: its kind and account, never its key. */
export const ToolConnectionView = z.object({
  id: z.uuid(), connector: ConnectorName, scope: z.enum(["personal", "org"]), account: z.string(),
  access: ConnectionAccess, repository_count: z.number().int(), host: z.string().nullable(), broken: z.string().nullable(), created_at: timestamp,
});
export type ToolConnectionView = z.output<typeof ToolConnectionView>;


/** Text a user sends. L1 (P1.2): it is stored and echoed into an event, so it may not carry an API key. */
/**
 * P18.2 D1, D7: what starting an interactive session returns. `command` holds placeholders valid for one lease, so this is the only
 * place they leave the server. `sandboxId` is the provider's id the CLI connects to.
 */
export const ClaudeSessionStart = z.object({
  sessionId: z.uuid(),
  messageId: z.uuid(),
  command: z.string(),
  leaseSeconds: z.number().positive(),
  notices: z.array(z.string()),
  sandboxId: z.string(),
});
export type ClaudeSessionStart = z.infer<typeof ClaudeSessionStart>;

export const MessageText = z.string().min(1).refine(hasNoKey, "message contains an API key");

export const Message = z.object({
  id: z.uuid(),
  session_id: z.uuid(),
  author: z.enum(["user", "agent"]),
  text: z.string(),
  state: z.enum(["queued", "pending", "running", "done", "failed", "dropped"]), // P17.3 D4: queued waits its turn; dropped never ran
  created_at: timestamp,
});

// P3.1: a machine row exists before its sandbox does ("creating"), and is kept after the sandbox is gone ("destroyed").
export const MachineState = z.enum(["creating", "running", "paused", "destroyed"]);

// A named sandbox record as the API shows it (P5.1 D7). `state` is null until a session starts its instance.
export const Sandbox = z.object({
  id: SandboxId,
  provider: z.enum(PROVIDERS),
  cpu: z.number().int().nullable(),
  memory_gib: z.number().int().nullable(),
  image: z.string().nullable(),
  timeout_minutes: z.number().int(),
  connection: ConnectionName.nullable(),
  state: MachineState.nullable(),
  active_sessions: z.number().int(),
});

// A sandbox provider connection as the API shows it (P8.1 D2). The key itself is never part of any view.
export const ProviderConnection = z.object({
  provider: z.enum(PROVIDERS),
  name: ConnectionName,
  created_at: timestamp,
  updated_at: timestamp,
});

// The kinds are P1.3 D6's normalized set; the raw harness line rides along in `raw`.
export const EventKind = z.enum([
  "message", "tool_call", "tool_result", "turn_started", "turn_completed", "turn_failed", "session_status",
]);

// P11.1 D1: the neutral payload of each kind. Adapters write these shapes and the CLI parses them. Defaults keep events
// stored before that phase readable.
const ToolInput = z.record(z.string(), z.unknown());
export const MessagePayload = z.union([
  z.object({ delta: z.string() }),
  z.object({ author: z.literal("user"), text: z.string() }),
  z.object({ text: z.string() }),
]);
export const ToolCallPayload = z.object({ id: z.string(), name: z.string(), input: ToolInput, parent_id: z.string().nullish() });
export const ToolResultPayload = z.object({ id: z.string(), output: z.string(), is_error: z.boolean() });
export const TurnCompletedPayload = z.object({ denied: z.array(z.object({ name: z.string(), input: ToolInput })).default([]) });
export const TurnFailedPayload = z.object({ reason: z.string() });
export const SessionStatusPayload = z.object({ status: Session.shape.status, reason: z.string().optional() });

/** P17.1 D1, D4: a bot as its maker sees it. `session_id` is its one session, or null until its first chat makes it. */
export const BotView = z.object({
  name: z.string(), harness: z.enum(HARNESSES), model: z.string(), session_id: z.uuid().nullable(), created_at: timestamp,
});

// P13.1 D5: a row of the session list. The title is the first message, cut to its first line, and is only set for the person
// who started the session (P9.1 D5). `mine` says whether that person is the caller.
export const SESSION_PAGE_MAX = 100;
export const SessionListing = z.object({
  id: z.uuid(),
  bot: z.string().nullable(),
  status: Session.shape.status,
  created_at: timestamp,
  last_activity: timestamp,
  mine: z.boolean(),
  title: z.string().nullable(),
});
export const SessionsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(SESSION_PAGE_MAX).default(50),
  mine: z.stringbool().default(false),
});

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
export type Sandbox = z.infer<typeof Sandbox>;
export type ProviderConnection = z.infer<typeof ProviderConnection>;
export type Message = z.infer<typeof Message>;
export type EventInput = z.input<typeof EventInput>;
export const BotRow = BotView.extend({ id: z.uuid() });

// P17.2 D1: a note as the person reads it in the API. `bot_id` is null for a person note.
export const NoteView = z.object({
  id: z.uuid(), bot_id: z.uuid().nullable(), text: z.string(), trusted: z.boolean(), created_at: timestamp,
});
export type NoteView = z.infer<typeof NoteView>;
export type BotView = z.infer<typeof BotView>;
export type BotRow = z.infer<typeof BotRow>;
export type SessionListing = z.infer<typeof SessionListing>;
export type Event = z.infer<typeof Event>;
