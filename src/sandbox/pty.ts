// A pseudo-terminal in a sandbox: a process the provider runs with a tty. The caller writes to it, resizes it and reads its output
// in order. Interactive terminals (src/session/terminal.ts) run on it. A driver implements `openPty` (src/sandbox/<name>/driver.ts); one without it
// has no relayed terminal, and a session on it says so.

import { z } from "zod";

export const PtySize = z.object({ cols: z.number().int().positive(), rows: z.number().int().positive() });
export type PtySize = z.infer<typeof PtySize>;

export interface PtyHandle {
  write(data: Uint8Array): Promise<void>;
  resize(size: PtySize): Promise<void>;
  /** Ends the process. */
  close(): Promise<void>;
  /** Settles once the process has exited, however it exited. */
  exited: Promise<void>;
}

/** Starts a shell with a tty in the sandbox. `onData` gets each chunk of its output, in order. */
export type OpenPty = (sandboxId: string, size: PtySize, onData: (chunk: Uint8Array) => void) => Promise<PtyHandle>;
