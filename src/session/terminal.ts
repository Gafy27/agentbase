// How a session's terminal reaches its sandbox (P18.2). Two attach categories (src/sandbox/attach.ts). `pty`: the server opens the
// sandbox's pty and relays it over a websocket. `ssh`: the server issues credentials for the CLI's own key, and the CLI connects. Neither
// path names a provider: each is reached through the sandbox adapter, and a provider in neither category is refused, never tried another way.

import { WebSocket } from "ws";
import { z } from "zod";
import { SandboxGoneError } from "../ports.ts";
import { SshCredentials } from "../sandbox/attach.ts";
import { SandboxId } from "../sandbox/record.ts";
import type { PtyHandle, PtySize } from "../sandbox/pty.ts";
import { ConflictError, NotFoundError, type Db } from "../storage/store.ts";
import { sessionSandbox, type SessionDeps } from "./interactive.ts";

/** The query a websocket terminal connects with: the machine, the session, and the size of the local terminal. */
export const TerminalQuery = z.object({
  name: SandboxId,
  session: z.uuid(),
  cols: z.coerce.number().int().positive(),
  rows: z.coerce.number().int().positive(),
});

/** A text frame from the client: the local terminal was resized. Binary frames are the terminal's input. */
export const ResizeFrame = z.object({ type: z.literal("resize"), cols: z.number().int().positive(), rows: z.number().int().positive() });

/** Close codes. The sandbox is gone (the CLI stops); the query or the provider refused the terminal (the CLI prints the reason and stops). */
export const CLOSE_GONE = 4410;
export const CLOSE_REFUSED = 1008;

/**
 * The command a terminal runs on connect. The session's start command is kept in memory and runs again on each reattach (it is
 * `tmux new-session -A`, so it attaches to the running session). After a server restart the tmux session is attached by its name.
 */
export const commandFor = (commands: Map<string, string>, session: string): string => commands.get(session) ?? `tmux attach -t ${session}`;

/**
 * Runs the session's command in a pty opened by `open`, and relays it over `socket`: binary frames are input, text frames are resizes,
 * and output goes back as binary. Closing the socket closes only this client of the pty; the tmux session keeps the agent running.
 */
export async function relayPty(
  socket: WebSocket,
  open: (size: PtySize, onData: (chunk: Uint8Array) => void) => Promise<PtyHandle>,
  size: PtySize,
  command: string,
): Promise<void> {
  const pty = await open(size, (chunk) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(chunk, { binary: true });
  });
  await pty.write(new TextEncoder().encode(`${command}\n`));
  socket.on("message", (data, isBinary) => {
    if (isBinary) {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
      void pty.write(new Uint8Array(bytes)).catch(() => undefined);
      return;
    }
    const resize = resizeOf(data.toString());
    if (resize) void pty.resize(resize).catch(() => undefined);
  });
  socket.on("close", () => void pty.close().catch(() => undefined));
  await pty.exited;
  if (socket.readyState === WebSocket.OPEN) socket.close(1000, "the session ended");
}

/** A text frame that is a resize, else undefined. */
function resizeOf(text: string): PtySize | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  const frame = ResizeFrame.safeParse(raw);
  return frame.success ? { cols: frame.data.cols, rows: frame.data.rows } : undefined;
}

/**
 * Serves one websocket terminal: the query names a session on this user's machine. A provider with no pty is refused with a close that
 * names it; the reason is shown to the person, and nothing else is tried.
 */
export async function serveTerminal(socket: WebSocket, db: Db, deps: SessionDeps, user: string, query: unknown, commands: Map<string, string>): Promise<void> {
  const parsed = TerminalQuery.safeParse(query);
  if (!parsed.success) return void socket.close(CLOSE_REFUSED, "a terminal needs a machine, a session and a size");
  const { name, session, cols, rows } = parsed.data;
  try {
    const { provider, sandbox, sandboxId } = sessionSandbox(db, deps, user, name, session);
    const openPty = sandbox.openPty;
    if (sandbox.attach !== "pty" || !openPty) return void socket.close(CLOSE_REFUSED, `${provider} has no terminal the server can relay`);
    await relayPty(socket, (size, onData) => openPty(sandboxId, size, onData), { cols, rows }, commandFor(commands, session));
  } catch (err) {
    if (err instanceof SandboxGoneError) return void socket.close(CLOSE_GONE, "the sandbox is gone: start a new session");
    if (err instanceof NotFoundError || err instanceof ConflictError) return void socket.close(CLOSE_REFUSED, err.message);
    console.error(err);
    socket.close(1011, "the terminal failed");
  }
}

/** The ssh category: credentials for the CLI's public key on the session's sandbox, and the command to run there. */
export const SshAttach = SshCredentials.extend({ command: z.string().min(1) });
export type SshAttach = z.infer<typeof SshAttach>;

/** Issues ssh credentials for `publicKey`. A provider outside the ssh category is refused by name, and nothing else is tried. */
export async function sshAttach(
  db: Db, deps: SessionDeps, user: string, name: string, session: string, publicKey: string, ttlSeconds: number, commands: Map<string, string>,
): Promise<SshAttach> {
  const { provider, sandbox, sandboxId } = sessionSandbox(db, deps, user, name, session);
  if (sandbox.attach !== "ssh" || !sandbox.sshCredentials) throw new ConflictError(`${provider} has no ssh path for this session`);
  const creds = await sandbox.sshCredentials(sandboxId, publicKey, ttlSeconds);
  return { ...SshCredentials.parse(creds), command: commandFor(commands, session) };
}
