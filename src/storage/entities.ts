// One zod schema per table (P20.1.6). Every row read from SQLite passes through one of these. A row that fails throws; nothing is coerced.

import { z } from "zod";
import { ConnectionName, ProviderName, SandboxId, SandboxProviderName } from "../sandbox/record.ts";

const Id = z.uuid();
/** ISO-8601 text as strftime writes it. Read as text: no coercion. */
const Timestamp = z.iso.datetime();
/** A BLOB. node:sqlite returns Uint8Array. */
const Sealed = z.instanceof(Uint8Array);
/** JSON stored as TEXT. Text that is not JSON is a failed row. */
const Json = z.string().transform((text, ctx) => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    ctx.addIssue({ code: "custom", message: "not JSON" });
    return z.NEVER;
  }
});

export const ConnectorName = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
export const ConnectionAccess = z.enum(["read", "write"]);
export const MachineState = z.enum(["creating", "running", "paused", "destroyed"]);

export const UserRow = z.object({ id: Id, created_at: Timestamp });

/** One Claude Code session on a machine (P21): its id, the repo it works in (or null), and when it started. */
export const ClaudeSessionRow = z.object({ id: Id, machine_id: Id, repo: z.string().nullable(), created_at: Timestamp });

export const MachineRow = z.object({
  id: Id,
  user_id: Id,
  name: SandboxId,
  provider: ProviderName,
  provider_sandbox_id: z.string().nullable(),
  connection: ConnectionName.nullable(),
  base_image_tag: z.string().nullable(),
  image: z.string().nullable(),
  cpu: z.number().int().nullable(),
  memory_gib: z.number().int().nullable(),
  timeout_minutes: z.number().int(),
  state: MachineState.nullable(),
  idle_at: Timestamp.nullable(),
  claimed_until: Timestamp.nullable(),
  harness_session_id: z.string().nullable(),
  created_at: Timestamp,
});
export type MachineRow = z.infer<typeof MachineRow>;

/** A provider connection as the API shows it: its metadata, never the key. */
export const ProviderConnection = z.object({ provider: SandboxProviderName, name: ConnectionName, updated_at: Timestamp });
export const SandboxKey = z.object({ sealed: Sealed });

export const SubscriptionSealed = z.object({ sealed: Sealed });

export const ConnectionRow = z.object({
  id: Id,
  user_id: Id,
  connector: ConnectorName,
  account: z.string(),
  sealed: Sealed.nullable(),
  details: Json.nullable(),
  access: ConnectionAccess,
  broken: z.string().nullable(),
  created_at: Timestamp,
});
export type ConnectionRow = z.infer<typeof ConnectionRow>;

/** A placeholder as the sandbox presents it: `agb_` and 43 URL-safe characters (32 random bytes). */
export const Placeholder = z.string().regex(/^agb_[A-Za-z0-9_-]{43}$/);

/** What the gateway learns from a placeholder on each request (P19.2 D1). Read on every request, so a destroyed machine stops at once. */
export const Caller = z.object({
  machine_id: Id,
  user_id: Id,
  connector: ConnectorName,
  connection_id: Id.nullable(),
  connection_sealed: Sealed.nullable(),
  details: Json.nullable(),
  scope: Json.nullable(),
  /** The Claude Code session the placeholder was minted for, or null. */
  session: z.string().nullable(),
});
export type Caller = z.infer<typeof Caller>;

/** What the API shows for a connection: its kind and account, never its key. */
export const ToolConnectionView = ConnectionRow.pick({ id: true, connector: true, account: true, access: true, broken: true, created_at: true });
export const ToolConnection = ConnectionRow.pick({ id: true, account: true, sealed: true, details: true, access: true });
