// The runner: what a turn needs from a sandbox, bound to one machine. The sandbox runner wraps the provider adapter (src/ports.ts):
// start, poll, kill and run are the adapter's own calls. `ensure` gives the machine's running sandbox, starting one when it has none.
// A test puts another Runner in its place; a turn never reaches a provider any other way.

import type { SandboxAdapter } from "../ports.ts";

export interface Poll {
  /** Whether the process is alive. A poll that saw it exit also returns all its output (src/sandbox/adapter.ts poll). */
  alive: boolean;
  /** The log's bytes from the offset to its current end. */
  chunk: Buffer;
}

export interface Runner {
  /** The id of the machine's running sandbox, starting one when none runs (src/session/interactive.ts runningSandbox). */
  ensure(): Promise<string>;
  /** Runs a command to completion in the sandbox and returns its stdout. */
  run(sandbox: string, command: string): Promise<string>;
  /** Writes a text file through the provider's file API. Optional: a runner without it places a login by a command (src/agents/login.ts). */
  writeFile?(sandbox: string, path: string, text: string): Promise<void>;
  /** Runs a command as root to completion. Optional: a runner without it places no system files (a test's fake, for one). */
  runAsRoot?(sandbox: string, command: string): Promise<string>;
  /** Starts `command` detached, its log under `key`. Returns the process id and the log's path. */
  start(sandbox: string, command: string, key: string): Promise<{ pid: string; logPath: string }>;
  poll(sandbox: string, pid: string, path: string, offset: number): Promise<Poll>;
  kill(sandbox: string, pid: string): Promise<void>;
}

/** The runner of a provider sandbox: the adapter's calls, with `ensure` supplied by the caller. */
export const sandboxRunner = (adapter: SandboxAdapter, ensure: () => Promise<string>): Runner => ({
  ensure,
  run: (sandbox, command) => adapter.run(sandbox, command),
  ...(adapter.writeFile && { writeFile: (sandbox: string, path: string, text: string) => adapter.writeFile!(sandbox, path, text) }),
  runAsRoot: (sandbox, command) => adapter.runAsRoot(sandbox, command),
  start: (sandbox, command, key) => adapter.start(sandbox, command, key),
  poll: (sandbox, pid, path, offset) => adapter.poll(sandbox, pid, path, offset),
  kill: (sandbox, pid) => adapter.kill(sandbox, pid),
});
