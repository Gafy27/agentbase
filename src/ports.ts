// What the app needs from a sandbox provider (P3.1 D2) and from a harness (P3.2). A provider or harness is added by writing
// one adapter of these shapes. The one process (src/serve/main.ts) has no worker; this file is only the shapes.

import type { Harness } from "./harness/spec.ts";
import type { KeyedProvider, SandboxRecord } from "./sandbox/record.ts";
import type { HarnessSpec, Launch } from "./harness/spec.ts";
import type { BuildLock, BuildState } from "./sandbox/provision.ts";
import type { OpenPty } from "./sandbox/pty.ts";
import type { AttachKind, SshCredentials } from "./sandbox/attach.ts";

/** The provider no longer has the sandbox. The session cannot continue (D5). */
export class SandboxGoneError extends Error {}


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
  /** Runs a shell command to completion and returns its stdout. Used to place and read back a sandbox's Claude login (src/claude/native.ts). */
  run(id: string, command: string): Promise<string>;
  /** Pause (E2B, InstaBox, Freestyle) or stop (Daytona): files survive either way. */
  suspend(id: string): Promise<void>;
  /** Throws SandboxGoneError when the provider no longer has it. */
  resume(id: string): Promise<void>;
  destroy(id: string): Promise<void>;
  /** How a terminal reaches the sandbox (src/sandbox/attach.ts). Absent for a provider in neither category: the attach path refuses it. */
  readonly attach?: AttachKind;
  /** A terminal in the sandbox with a tty (src/sandbox/pty.ts). The `pty` category. */
  openPty?: OpenPty;
  /** ssh credentials for the CLI's own public key, valid for `ttlSeconds`. The `ssh` category (InstaBox). */
  sshCredentials?: (id: string, publicKey: string, ttlSeconds: number) => Promise<SshCredentials>;
}

export interface HarnessAdapter {
  /** The shell command for one launch: a turn's message, or an interactive session (P18.1 D4). */
  command(spec: HarnessSpec, launch: Launch): string;
}

export interface Adapters {
  /** The sandbox adapter for one provider, built from the key of one connection (P8.1 D5). Nothing here reads the environment. */
  sandbox(provider: KeyedProvider, apiKey: string): SandboxAdapter;
  harnesses: Record<Harness, HarnessAdapter>;
}
