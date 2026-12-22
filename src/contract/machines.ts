// Machines: a named sandbox, or a device (the user's computer). A machine is addressed by its name on every host; a cloud host keeps its
// UUID inside itself. The reply is what the desktop and the CLI read; a host that cannot know a field leaves it out of its reply.

import { z } from "zod";

/** A name a person chooses: a lowercase slug, 1 to 63 characters (src/sandbox/record.ts SandboxId). */
export const MachineName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "must be 1 to 63 lowercase letters, digits or dashes, starting with a letter");
/** A route's :id: a machine's name. The host answers 404 for a name it does not hold. */
export const MachineRef = z.object({ id: z.string().min(1) });

/** A machine's state: running, or paused, which the next turn or resume starts again. */
export const MachineState = z.enum(["running", "paused"]);
export const MachineKind = z.enum(["sandbox", "device"]);

/** An ADE install or pairing running now on a machine, or the last one that failed, by ADE name (src/api/routes.ts adeWork). */
export const AdeWork = z.record(
  z.string(),
  z.object({ state: z.enum(["installing", "failed"]), error: z.string().optional(), since: z.string() }),
);

/** A machine's tool sync (src/composio/sweep.ts): when it synced, and what it could not do. Only a host with tools reports it. */
export const ToolSync = z.object({
  synced_at: z.string().nullable(), error: z.string().nullable(), note: z.string().nullable(), next_at: z.string().nullable(), failures: z.number().int(), due: z.boolean(),
});

export const Machine = z.object({
  /** The machine's UUID: a stable identity, shown for reference. A route addresses a machine by its name, on every host. */
  id: z.string().min(1),
  name: MachineName,
  provider: z.string().min(1),
  /** null when the provider fixes the size (E2B takes a template, not cpu and memory). */
  cpu: z.number().int().nullable(),
  memory_gib: z.number().int().nullable(),
  timeout_minutes: z.number().int(),
  state: MachineState,
  kind: MachineKind,
  /** The service ADEs this machine is paired with, by name. A host with no ADEs answers []. */
  paired_ades: z.array(z.string()),
  ade_work: AdeWork.optional(),
  tool_sync: ToolSync.nullish(),
});
export type Machine = z.infer<typeof Machine>;
export const Machines = z.array(Machine);

/** A machine made with a token: a device's computer runs the daemon with it, and it is shown once (docs/devices.md). */
export const DeviceMachine = Machine.extend({ token: z.string().min(1).optional() });

/**
 * A request to make a machine. It refuses unknown keys: a client that sends cpu to a fixed-size provider gets a 400, not a silent drop.
 * The rest of the record's rules (each provider's sizes, timeouts and images) are checked by the host against its own providers.
 */
export const MachineCreate = z.strictObject({
  name: MachineName,
  provider: z.string().min(1),
  cpu: z.number().int().positive().optional(),
  memory_gib: z.number().int().positive().optional(),
  timeout_minutes: z.number().int().positive().optional(),
  image: z.string().min(1).max(200).optional(),
  connection: MachineName.optional(),
});
export type MachineCreate = z.infer<typeof MachineCreate>;

/** The check of a machine: its state after the check, and each cause that would stop an agent session starting (src/agent/turns.ts check). */
export const MachineCheck = z.object({
  machine: z.object({ name: MachineName, kind: MachineKind, state: z.string() }),
  findings: z.array(z.object({ cause: z.string(), detail: z.string(), agent: z.string().optional() })),
});
export type MachineCheck = z.infer<typeof MachineCheck>;

/** A machine's pairing link for an ADE (ades.ts): the link is shown once and never stored. */
export const PairingLink = z.object({ link: z.string().min(1) });
export type PairingLink = z.infer<typeof PairingLink>;
