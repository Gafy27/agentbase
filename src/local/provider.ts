// What a sandbox provider must do for the run (P19.3 D1). A provider that cannot carry the relay's frames to the sandbox, and give
// the sandbox a terminal, is not offered.

import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import type { Config } from './config.ts';

/** A machine's name, the part after the prefix. It is part of the sandbox's name, so it is lowercase letters, digits and `-`. */
export const MachineName = z.string().regex(/^[a-z0-9-]+$/);

export interface Size {
  cols: number;
  rows: number;
}

/** The run's own stdio for a terminal. A provider whose terminal is a process on this computer may ignore it. */
export interface TerminalIO {
  input: Readable;
  output: Writable;
  size: Size;
}

export interface Terminal {
  /** Resolves when the terminal's command has ended. */
  exited: Promise<void>;
  resize(size: Size): Promise<void>;
  kill(): Promise<void>;
}

/**
 * One run's connection to one sandbox: the relay's channel (the model traffic, which the run carries to its socket) and the terminal.
 * The channel is the SSH tunnel for InstaBox and a streamed command over the provider's API for E2B (P19.3 S3).
 */
export interface Session {
  /** Resolves once the channel is up. */
  ready(): Promise<void>;
  /** Resolves when the channel is gone: the run's model path is then gone too (S4). */
  exited: Promise<unknown>;
  /** Ends the channel. Closing it is what revokes the sandbox's route to the model (S2). */
  close(): void;
  /** Starts `command` in the sandbox's terminal. The command's end ends the terminal. */
  terminal(command: string, io: TerminalIO): Promise<Terminal>;
}

export interface OpenInput {
  /** The machine's name, for labels. */
  name: string;
  /** The run dir, 0700, for any files or pids the session keeps. */
  dir: string;
  /** The run's unix socket: the relay carries each connection to it. */
  socketPath: string;
  /** Writes a line to the machine's log file (not the terminal). */
  log: (line: string) => void;
  /** The config, with this run's relay port already chosen. */
  settings: Config;
}

export interface Provider {
  /** Creates a sandbox named `<prefix><name>` and returns its id. */
  create(name: string): Promise<string>;
  /** Starts a paused sandbox again, with its disk. */
  resume(id: string): Promise<void>;
  /** Pauses a sandbox: its disk and processes are kept. */
  pause(id: string): Promise<void>;
  /** Deletes a sandbox and its disk. */
  destroy(id: string): Promise<void>;
  /** Every sandbox the account holds whose name starts with the prefix, with its machine name. */
  list(): Promise<{ id: string; name: string }[]>;
  /** Copies a local directory into the sandbox at `remoteDir`, replacing files of the same name. */
  upload(id: string, localDir: string, remoteDir: string): Promise<void>;
  /** Runs a shell command in the sandbox and returns its stdout. */
  exec(id: string, command: string): Promise<string>;
  /** Opens the run's session to the sandbox. The sandbox is started first if it is paused. */
  open(id: string, input: OpenInput): Promise<Session>;
}
