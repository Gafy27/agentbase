// The sandbox calls a service ADE's flows take. A leaf module: the local flows (core.ts) and the Worker (cloud/src/ades.ts) both import the
// type from here, so the Worker never loads the flows' node-only modules. Each provider's driver supplies them (src/sandbox/adapter.ts, cloud/src/ades.ts).

import type { PortAddress } from "../sandbox/port.ts";

/** The sandbox calls the flows use. A driver with a port and an exec satisfies it. */
export interface AdeOps {
  resume(id: string): Promise<void>;
  run(id: string, command: string): Promise<string>;
  /** Runs a command as root (src/ports.ts runAsRoot): the steps that write under the prefix, the probe directory, PATH and systemd. */
  runAsRoot(id: string, command: string): Promise<string>;
  /** Absent for a provider that cannot publish a port: the flows say so by name and stop (src/sandbox/port.ts). */
  publishPort?(id: string, port: number): Promise<PortAddress>;
  /** Waits until the published URL answers over HTTP, so a link is never returned before the desktop app can reach it. Absent: no wait. */
  awaitReachable?(url: string): Promise<void>;
}
