// What a turn needs from a sandbox provider (P3.1 D2) and from a harness (P3.2). The worker knows only these two
// shapes, so a provider or harness is added by writing one adapter. Neither exists yet; tests use fakes.ts.

import type { Harness } from "../harness/spec.ts";
import type { Provider, SandboxRecord } from "../sandbox/record.ts";
import type { HarnessSpec, Launch } from "../harness/spec.ts";
import type { BuildLock, BuildState } from "../sandbox/provision.ts";
import type { EventKind } from "../storage/entities.ts";

/** The provider no longer has the sandbox. The session cannot continue (D5). */
export class SandboxGoneError extends Error {}

/** A device's daemon did not answer a command in time. The turn fails and the session stays usable (P16.1 D5). */
export class DeviceOfflineError extends Error {}

export interface SandboxAdapter {
  /** The name of the base image sandboxes start from (P3.1 D1). The machine row records it. */
  readonly imageTag: string;
  /**
   * Builds the base image on this connection's account when `spec` uses it and it is missing, or waits for another worker's
   * build (P6.1). Absent for a provider with no build step. Throws ImageBuildError.
   */
  readonly ensureImage?: (spec: Pick<SandboxRecord, "image">, lock: BuildLock, progress: (state: BuildState) => Promise<void> | void) => Promise<void>;
  /** Creates a sandbox carrying `tag` (the machine row id) as a provider tag (P3.1 L1). Returns the provider's id. */
  create(spec: Pick<SandboxRecord, "cpu" | "memory_gib" | "image">, tag: string): Promise<string>;
  /** Every sandbox the service created at this provider, with its tag. */
  list(): Promise<{ id: string; tag: string }[]>;
  /** Starts `command` detached, output redirected to a log file named by `key`. */
  start(id: string, command: string, key: string): Promise<{ pid: string; logPath: string }>;
  /** One provider call: whether the process is alive, and the log's bytes from `offset` to its current end. */
  poll(id: string, pid: string, path: string, offset: number): Promise<{ alive: boolean; chunk: Buffer }>;
  kill(id: string, pid: string): Promise<void>;
  /** Pause (E2B, InstaBox, Freestyle) or stop (Daytona): files survive either way. */
  suspend(id: string): Promise<void>;
  /** Throws SandboxGoneError when the provider no longer has it. */
  resume(id: string): Promise<void>;
  destroy(id: string): Promise<void>;
}

/** One output line of a harness, as one event. */
export interface HarnessLine {
  kind: EventKind;
  payload: Record<string, unknown>;
  harness_session_id?: string;
}

export interface HarnessAdapter {
  /** The shell command for one launch: a turn's message, or an interactive session (P18.1 D4). */
  command(spec: HarnessSpec, launch: Launch): string;
  /** Null for a line that is not an event (stderr, or an event this adapter has no kind for). */
  parse(line: string): HarnessLine | null;
  /** P17.3 D2: the input tokens one model call carried, when the line reports it. Absent for a harness that does not report it. */
  contextTokens?(line: string): number | undefined;
}

export interface Adapters {
  /** The sandbox adapter for one provider, built from the key of one connection (P8.1 D5). Nothing here reads the environment. */
  sandbox(provider: Provider, apiKey: string): SandboxAdapter;
  harnesses: Record<Harness, HarnessAdapter>;
}
