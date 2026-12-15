// One zod schema per table (P20.1.6). Every row read from SQLite passes through one of these. A row that fails throws; nothing is coerced.

import { z } from "zod";
import { ConnectionName, ProviderName, SandboxId, SandboxProviderName } from "../sandbox/record.ts";
import { TurnState } from "../agent/events.ts";
import { PermissionMode } from "../agent/approvals.ts";

const Id = z.uuid();
/** ISO-8601 text as strftime writes it. Read as text: no coercion. */
const Timestamp = z.iso.datetime();
/** A BLOB. node:sqlite returns Uint8Array. */
const Sealed = z.instanceof(Uint8Array);
/** JSON stored as TEXT. Text that is not JSON is a failed row. */
export const Json = z.string().transform((text, ctx) => {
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

/**
 * One agent session on a machine (P21): its id, the agent it runs (src/agents/registry.ts), the repo it works in, the model it runs (or null),
 * its permission policy (P21.4), and when it ended (P21.3) or started.
 */
export const AgentSessionRow = z.object({
  id: Id, machine_id: Id, agent: z.string().min(1), repo: z.string().nullable(), model: z.string().nullable(), policy: PermissionMode,
  ended_at: Timestamp.nullable(), created_at: Timestamp,
});

export type AgentSessionRow = z.infer<typeof AgentSessionRow>;

/** One turn of a session (P21.3). `sandbox`, `pid` and `log_path` are set once its process is started. */
export const TurnRow = z.object({
  id: Id,
  user_id: Id,
  session: Id,
  prompt: z.string(),
  state: TurnState,
  sandbox: z.string().nullable(),
  pid: z.string().nullable(),
  log_path: z.string().nullable(),
  read_offset: z.number().int().nonnegative(),
  approval_offset: z.number().int().nonnegative(),
  created_at: Timestamp,
  ended_at: Timestamp.nullable(),
});
export type TurnRow = z.infer<typeof TurnRow>;

/** A stored event as read: its id and its payload, which is the JSON of the event (src/agent/events.ts). */
export const EventRow = z.object({ id: z.number().int(), payload: Json });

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
  /** JSON: the service ADEs this machine's sandbox is paired with (src/ades/core.ts). Read with pairedAdesOf. */
  paired_ades: z.string().nullable(),
});
export type MachineRow = z.infer<typeof MachineRow>;

/** A provider connection as the API shows it: its metadata, never the key. */
export const ProviderConnection = z.object({ provider: SandboxProviderName, name: ConnectionName, updated_at: Timestamp });
export const SandboxKey = z.object({ sealed: Sealed });

export const SubscriptionSealed = z.object({ sealed: Sealed });
/** A login as the API lists it: its provider and when it is expected to last. The sealed value is never listed. */
export const SubscriptionView = z.object({ provider: z.string(), expires_at: Timestamp });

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
  /** The agent session the placeholder was minted for, or null. */
  session: z.string().nullable(),
});
export type Caller = z.infer<typeof Caller>;

/** What the API shows for a connection: its kind and account, never its key. */
export const ToolConnectionView = ConnectionRow.pick({ id: true, connector: true, account: true, access: true, broken: true, created_at: true });
export const ToolConnection = ConnectionRow.pick({ id: true, account: true, sealed: true, details: true, access: true });

/** What `/machines` shows as a machine's state (P21.3 step 2). `running` while its sandbox runs; otherwise `paused`, and the next turn or resume starts it. */
export const MachineStatus = z.enum(["running", "paused"]);
/** A `sandbox` runs on a provider; a `device` is the user's computer (docs/device-sandboxes.md). */
export const MachineKind = z.enum(["sandbox", "device"]);

/** A machine as the API shows it: the row, with its `state` and `kind` derived from it. */
/** The service ADEs a machine is paired with, from the JSON the row holds. */
export const pairedAdesOf = (raw: string | null): string[] => z.array(z.string()).parse(JSON.parse(raw ?? "[]"));

export const machineView = (row: MachineRow) => ({
  ...row,
  paired_ades: pairedAdesOf(row.paired_ades),
  state: row.state === MachineState.enum.running ? MachineStatus.enum.running : MachineStatus.enum.paused,
  kind: row.provider === ProviderName.enum.device ? MachineKind.enum.device : MachineKind.enum.sandbox,
});
