// A client profile (P21.5, design 5): what differs for one client, as data that zod checks and two pure functions. A profile receives plain
// values only. It has no reference to the server, the machine or the event stream, so it cannot reach them. The core reads it through
// `adapterSettings`, and nothing else in the core knows a profile exists.

import { z } from "zod";
import { PermissionMode } from "../../agent/approvals.ts";
import { SandboxId } from "../../sandbox/record.ts";

/** The executable every client starts (design 5). It is the same on every machine. */
export const COMMAND = "agentbase";

/** The data of a profile. Checked when the registry loads, so a bad profile fails at startup, not on a thread. */
export const ProfileData = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/, "a profile id is lowercase letters, digits and dashes"),
  /** The protocol version to answer when the client asks for one the adapter does not implement (src/acp/core/protocol.ts). */
  preferredVersion: z.number().int().positive().optional(),
  defaults: z.object({ permissions: PermissionMode }),
});

export interface ClientProfile extends z.infer<typeof ProfileData> {
  /** The client's cwd, rewritten before the project is resolved. Identity for every client that sends a plain absolute path. */
  normalizeCwd: (cwd: string) => string;
}

export const keepCwd = (cwd: string): string => cwd;

/** The arguments of `agentbase acp` for one machine, with the permission flag only when a card names one (design 5.1). */
export const acpArgs = (machine: string, permissions?: PermissionMode): string[] => [
  "acp",
  "--machine",
  SandboxId.parse(machine),
  ...(permissions === undefined ? [] : ["--permissions", PermissionMode.parse(permissions)]),
];

/** What the core takes from a profile, and nothing else. A `--permissions` value given on the command line overrides the profile's default. */
export const adapterSettings = (profile: ClientProfile, permissions?: PermissionMode) => ({
  policy: permissions ?? profile.defaults.permissions,
  preferredVersion: profile.preferredVersion,
  normalizeCwd: profile.normalizeCwd,
});
