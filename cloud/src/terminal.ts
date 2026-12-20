// The terminal relay (P5.1). A client's websocket reaches the pty of one session on one machine. The Worker checks the session and
// wakes a paused sandbox, then hands the socket to the user's object, which relays the pty. After the last client leaves, the object
// keeps the pty for PTY_KEEP_SECONDS so a reconnect gets the same screen. Then it closes the pty, and tmux keeps the session running.
import { z } from "zod";
import { principalOf, userObject, type RouteContext } from "./access";
import type { PtySize } from "./e2b";
import { HttpError, invalidRequest, quotaExceeded } from "./http";
import { ensureRunning } from "./machines";
import { CONNECTION_NAME } from "./providers";
import { loadSettings } from "./settings";

/** The query a terminal connects with: the machine's name, the session, and the size of the client's terminal. */
export const TerminalQuery = z.object({
  name: CONNECTION_NAME,
  session: z.uuid(),
  cols: z.coerce.number().int().positive(),
  rows: z.coerce.number().int().positive(),
});

/** Kept on each socket, so a socket that outlives the object's memory still knows which pty it belongs to. */
export interface Attachment {
  name: string;
  session: string;
  size: PtySize;
}

/** How a socket closes: the code and the reason the client sees. The codes are the local server's, so the CLI reads them the same way. */
export interface Close {
  code: number;
  reason: string;
}
export const ENDED: Close = { code: 1000, reason: "the session ended" };
export const FAILED: Close = { code: 1011, reason: "the terminal failed" };
export const GONE: Close = { code: 4410, reason: "the sandbox is gone: start a new session" };

/** A pty that cannot open. Its clients close with `close`. */
export class TerminalFailure extends Error {
  constructor(readonly close: Close) {
    super(close.reason);
  }
}

/** The command a pty runs. tmux keeps the agent running, so attaching reaches it again. The session id is a uuid, so it is safe in a shell. */
export function attachCommand(session: string): string {
  return `tmux attach -t ${session}`;
}

/** A text frame from the client: the terminal was resized. Binary frames are its input. */
const ResizeFrame = z.object({ type: z.literal("resize"), cols: z.number().int().positive(), rows: z.number().int().positive() });

/** The size in a text frame, or undefined when the frame is not a resize. */
export function resizeOf(text: string): PtySize | undefined {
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
 * The Worker's part. It checks the upgrade, the session and its machine, and wakes a paused sandbox. Then the user's object takes the
 * socket. A request that fails here never reaches the object, so it gets the same error body as every other route.
 */
export async function terminal(ctx: RouteContext): Promise<Response> {
  if (ctx.request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    throw new HttpError(426, "a terminal is a websocket: send Upgrade: websocket");
  }
  const query = TerminalQuery.safeParse(Object.fromEntries(new URL(ctx.request.url).searchParams));
  if (!query.success) throw invalidRequest(query.error);
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  const row = await user.machineNamed(userId, query.data.name);
  // Another user's session is not in this object at all, so it is not found here.
  if (!row || !(await user.sessionOn(userId, query.data.session, row.id))) throw new HttpError(404, "not found");
  await ensureRunning(ctx.env, user, userId, row);
  const response = await user.fetch(ctx.request);
  if (response.status === 429) throw quotaExceeded("open_terminals", loadSettings(ctx.env).QUOTA_OPEN_TERMINALS);
  return response;
}
