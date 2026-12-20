// What the app needs from a sandbox provider. A provider is added by writing one adapter of this shape. Agents are
// in src/agents (agent.ts). The one process (src/api/main.ts) has no worker; this file is only the shapes.

import { z } from "zod";
import type { KeyedProvider, SandboxRecord } from "./sandbox/record.ts";
import type { BuildLock, BuildState } from "./sandbox/provision.ts";
import type { OpenPty } from "./sandbox/pty.ts";
import type { AttachKind, SshCredentials } from "./sandbox/attach.ts";
import type { PortAddress } from "./sandbox/port.ts";

/** The provider no longer has the sandbox. The session cannot continue. */
export class SandboxGoneError extends Error {}


export interface SandboxAdapter {
  /** The name of the base image sandboxes start from. The machine row records it. */
  readonly imageTag: string;
  /**
   * Builds the base image on this connection's account when `spec` uses it and it is missing, or waits for another worker's
   * build. Absent for a provider with no build step. Throws ImageBuildError.
   */
  readonly ensureImage?: (spec: Pick<SandboxRecord, "image" | "cpu" | "memory_gib">, lock: BuildLock, progress: (state: BuildState) => Promise<void> | void) => Promise<void>;
  /** Creates a sandbox carrying `tag` (the machine row id) as a provider tag. Returns the provider's id. */
  create(spec: Pick<SandboxRecord, "cpu" | "memory_gib" | "image">, tag: string): Promise<string>;
  /** Every sandbox the service created at this provider, with its tag, and its state at the provider when the provider reports one. */
  list(): Promise<{ id: string; tag: string; state?: "running" | "paused" }[]>;
  /** Starts `command` detached, output redirected to a log file named by `key`. */
  start(id: string, command: string, key: string): Promise<{ pid: string; logPath: string }>;
  /** One provider call: whether the process is alive, and the log's bytes from `offset` to its current end. */
  poll(id: string, pid: string, path: string, offset: number): Promise<{ alive: boolean; chunk: Buffer }>;
  kill(id: string, pid: string): Promise<void>;
  /** Runs a shell command to completion and returns its stdout. Used to place and read back a sandbox's agent login (src/agents/login.ts). */
  run(id: string, command: string): Promise<string>;
  /**
   * Writes a text file at an absolute path through the provider's own file API, so the text never appears in a command. Absent for a provider
   * without one: its logins are placed by a command (src/agents/login.ts placeLoginFile).
   */
  writeFile?(id: string, path: string, text: string): Promise<void>;
  /**
   * Runs a shell command as root to completion and returns its stdout. For the steps that change the system (an ADE's install under
   * its prefix, its systemd unit). It goes through the provider's own root exec where it has one (Agent37, Freestyle), else through
   * the sandbox user, who must be root or have passwordless sudo (adapter.ts `asRoot`). Throws when neither holds.
   */
  runAsRoot(id: string, command: string): Promise<string>;
  /** Pause (E2B, InstaBox, Freestyle) or stop (Daytona): files survive either way. */
  suspend(id: string): Promise<void>;
  /** Throws SandboxGoneError when the provider no longer has it. */
  resume(id: string): Promise<void>;
  destroy(id: string): Promise<void>;
  /** How a terminal reaches the sandbox (src/sandbox/attach.ts). Absent for a provider in neither category: the attach path refuses it. */
  readonly attach?: AttachKind;
  /** A terminal in the sandbox with a tty (src/sandbox/pty.ts). The `pty` category. */
  openPty?: OpenPty;
  /** A port of the sandbox published at an address (src/sandbox/port.ts). Absent for a provider that cannot publish one: the callers refuse by name. */
  publishPort?: (id: string, port: number) => Promise<PortAddress>;
  /** Waits until a published URL answers over HTTP (src/sandbox/adapter.ts). The ADE flows call it before they return a pairing link. */
  awaitReachable?: (url: string) => Promise<void>;
  /** ssh credentials for the CLI's own public key, valid for `ttlSeconds`. The `ssh` category (InstaBox). */
  sshCredentials?: (id: string, publicKey: string, ttlSeconds: number) => Promise<SshCredentials>;
}

export interface Adapters {
  /** The sandbox adapter for one provider, built from the key of one connection. Nothing here reads the environment. */
  sandbox(provider: KeyedProvider, apiKey: string): SandboxAdapter;
}

/** The store: one SQL handle, synchronous. Node: node:sqlite (src/adapters/sqlite-node.ts). Workers: Durable Object SQLite. */
export type { Db as Store } from "./storage/store.ts";

/** A job's name: lowercase words joined by `:`, `-`, `_` or `.` (`idle-check`, `turn:<id>`). */
export const JobName = z.string().regex(/^[a-z][a-z0-9:._-]{0,127}$/, "a job name is lowercase words, at most 128 characters");
export type JobName = z.infer<typeof JobName>;

/**
 * Work that runs later, by name, with one handler per name. A name holds one time: scheduling it again moves it.
 * Node: setTimeout in this process (src/adapters/jobs-node.ts). Workers: one alarm per object, with the job list in a table, so a
 * job scheduled before a restart still runs after it.
 */
export interface Jobs {
  /** Registers the handler for `name`. Registering again replaces it. */
  on(name: string, handler: () => void | Promise<void>): void;
  /** Runs `name` at `at` (milliseconds since the epoch). A name that is already scheduled moves to the new time. */
  schedule(name: string, at: number): void;
  /** Drops the time of `name`, if it has one. */
  cancel(name: string): void;
  /** Drops every time and every handler. */
  stop(): void;
}
