// How a terminal reaches a sandbox. Two categories: `pty` (the server opens a pty in the sandbox and relays it over a websocket) and
// `ssh` (the server issues ssh credentials for the sandbox, and the CLI connects with them). A provider in neither has no attach path.

import { z } from "zod";

export const AttachKind = z.enum(["pty", "ssh"]);
export type AttachKind = z.infer<typeof AttachKind>;

/**
 * What an ssh connection to a sandbox needs: the host, the known_hosts line that pins the host key, and, when the provider signs the CLI's key,
 * the certificate for it. Without one, the sandbox has been told to accept the CLI's key itself (Boat's sshKey), and the CLI offers that key alone.
 */
export const SshCredentials = z.object({
  host: z.string().min(1),
  port: z.number().int().positive(),
  username: z.string().min(1),
  certificate: z.string().min(1).optional(),
  knownHostsLine: z.string().min(1),
});
export type SshCredentials = z.infer<typeof SshCredentials>;

/** The category a driver's optional methods place it in. A driver with a pty is `pty`; one that issues ssh credentials is `ssh`. */
export const attachKindOf = (driver: { openPty?: unknown; sshCredentials?: unknown }): AttachKind | undefined =>
  driver.openPty ? "pty" : driver.sshCredentials ? "ssh" : undefined;
