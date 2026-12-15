// The only file that calls the shell. Every argument is checked with zod before it is sent, and every reply or event is checked after
// it arrives. The API token never reaches this file: the shell adds it.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { z } from "zod";
import type { Method, Transport } from "./api/client.ts";
import { EVENTS } from "./constants.ts";
import {
  ApiReply, ConnectionInfo, DesktopSettings, PtyData, PtyExit, SelectMachine, StreamChunk, StreamEnd,
} from "./schemas.ts";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Calls a shell command, with its arguments checked first and its reply checked after. A refused call is an Error with the shell's message. */
async function call<T>(command: string, args: Record<string, unknown>, reply: z.ZodType<T>): Promise<T> {
  try {
    return reply.parse(await invoke(command, args));
  } catch (err) {
    throw new Error(message(err));
  }
}

const ApiArgs = z.object({ method: z.enum(["GET", "POST", "DELETE"]), path: z.string().startsWith("/"), body: z.unknown().nullable() });

/** The transport for the API client: each request goes through the shell, which adds the token. */
export const shellTransport: Transport = async (method: Method, path: string, body?: unknown) => {
  const args = ApiArgs.parse({ method, path, body: body ?? null });
  return call("api_call", args, ApiReply);
};

export const connectionInfo = () => call("connection_info", {}, ConnectionInfo);

/** desktop.json, or null when the file is not there. */
export async function desktopSettings(): Promise<z.infer<typeof DesktopSettings> | null> {
  const text = await call("read_desktop_settings", {}, z.string().nullable());
  if (text === null) return null;
  return DesktopSettings.parse(JSON.parse(text));
}

/** The tray's API state and machines. It is the app's own summary, so the shell only shows it. */
export const TrayStatus = z.object({
  api: z.enum(["checking", "connected", "unreachable"]),
  machines: z.array(z.object({ name: z.string().min(1), state: z.enum(["ready", "suspended"]) })),
});
export const setTrayStatus = (status: z.infer<typeof TrayStatus>) => call("tray_status", { status: TrayStatus.parse(status) }, z.null());

/** Opens a server-sent stream from the API. Chunks arrive as `api-stream` events, and `api-stream-end` ends it. */
const StreamArgs = z.object({ streamId: z.string().min(1), path: z.string().startsWith("/") });
export const streamStart = (streamId: string, path: string) => call("api_stream_start", StreamArgs.parse({ streamId, path }), z.null());
export const streamStop = (streamId: string) => call("api_stream_stop", { streamId: z.string().min(1).parse(streamId) }, z.null());

export interface StreamHandlers {
  onChunk: (chunk: Uint8Array, streamId: string) => void;
  onEnd: (end: z.infer<typeof StreamEnd>) => void;
}

/** Listens for the stream events of every stream; each handler sees only the stream ids it asked about. */
export async function listenStreams(handlers: StreamHandlers): Promise<UnlistenFn[]> {
  const chunk = await listen(EVENTS.streamChunk, (e) => {
    const c = StreamChunk.parse(e.payload);
    handlers.onChunk(Uint8Array.from(c.chunk), c.streamId);
  });
  const end = await listen(EVENTS.streamEnd, (e) => handlers.onEnd(StreamEnd.parse(e.payload)));
  return [chunk, end];
}

/** Opens a program in a terminal with the id the webview chose, so its output can be listened for before the program starts. */
export const ptyOpen = (args: { id: number; program: string; args: string[]; cwd?: string; cols: number; rows: number }) =>
  call("pty_open", { ...args, cwd: args.cwd ?? null }, z.null());
const TerminalId = z.number().int().positive();
export const ptyWrite = (id: number, data: Uint8Array) => call("pty_write", { id: TerminalId.parse(id), data: Array.from(data) }, z.null());
export const ptyResize = (id: number, cols: number, rows: number) => call("pty_resize", { id: TerminalId.parse(id), cols: z.number().int().positive().parse(cols), rows: z.number().int().positive().parse(rows) }, z.null());
export const ptyClose = (id: number) => call("pty_close", { id: TerminalId.parse(id) }, z.null());

export interface PtyHandlers {
  onData: (id: number, data: Uint8Array) => void;
  onExit: (id: number, code: number | null) => void;
}

export async function listenPty(handlers: PtyHandlers): Promise<UnlistenFn[]> {
  const data = await listen(EVENTS.ptyData, (e) => {
    const d = PtyData.parse(e.payload);
    handlers.onData(d.id, Uint8Array.from(d.data));
  });
  const exit = await listen(EVENTS.ptyExit, (e) => {
    const x = PtyExit.parse(e.payload);
    handlers.onExit(x.id, x.code);
  });
  return [data, exit];
}

/** The machine the tray menu picked. */
export const listenSelectMachine = (onSelect: (name: string) => void): Promise<UnlistenFn> =>
  listen(EVENTS.tray, (e) => onSelect(SelectMachine.parse(e.payload)));
