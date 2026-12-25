// The only file that calls the shell. Every argument is checked with zod before it is sent, and every reply or event is checked after
// it arrives. The API token never reaches this file: the shell adds it.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { z } from "zod";
import type { Method } from "./api/client.ts";
import { EVENTS } from "./constants.ts";
import { ApiReply, CloudState, ConnectionState, DesktopSettings, PtyData, PtyExit, SelectMachine, ServerName } from "./schemas.ts";

/** Calls a shell command, with its reply checked. A refused call is an Error with the shell's message. */
async function call<T>(command: string, args: Record<string, unknown>, reply: z.ZodType<T>): Promise<T> {
  try {
    return reply.parse(await invoke(command, args));
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err));
  }
}

const ApiArgs = z.object({ method: z.enum(["GET", "POST", "DELETE"]), path: z.string().startsWith("/"), body: z.unknown().nullable() });

/** The transport for the API client: each request goes through the shell, which adds the token. */
export const shellTransport = async (method: Method, path: string, body?: unknown) => {
  const args = ApiArgs.parse({ method, path, body: body ?? null });
  return call("api_call", args, ApiReply);
};

/** The local server's API, whatever server is in use (local_api_call in api.rs). */
export const localTransport = async (method: Method, path: string, body?: unknown) => {
  const args = ApiArgs.parse({ method, path, body: body ?? null });
  return call("local_api_call", args, ApiReply);
};

/** desktop.json, or null when the file is not there. */
export async function desktopSettings(): Promise<z.infer<typeof DesktopSettings> | null> {
  const text = await call("read_desktop_settings", {}, z.string().nullable());
  if (text === null) return null;
  return DesktopSettings.parse(JSON.parse(text));
}

/** Cloud mode: the state, and the browser sign-in and sign-out. The shell holds the tokens; the webview gets only CloudState. */
export const cloudState = () => call("cloud_state", {}, CloudState);
export const cloudSignIn = (password: string) => call("cloud_sign_in", { password: z.string().min(1).parse(password) }, z.null());
export const cloudSignOut = () => call("cloud_sign_out", {}, z.null());
export async function listenCloudState(onState: (state: CloudState) => void): Promise<UnlistenFn> {
  return listen(EVENTS.cloud, (e) => onState(CloudState.parse(e.payload)));
}

/** The servers the app can use, and which one is in use. */
export const connectionState = () => call("connection_state", {}, ConnectionState);
/** Makes a server the one in use: the terminals open on the old one close, and the machine list reloads. */
export const connectionUse = (name: string) => call("connection_use", { name: ServerName.parse(name) }, z.null());
/** Opens the browser at a server's sign-in; the shell takes the tokens when the browser returns. */
export const connectionAdd = (name: string, url: string) => call("connection_add", { name: ServerName.parse(name), url }, z.null());
export const connectionSignIn = (name: string, password: string) =>
  call("connection_sign_in", { name: ServerName.parse(name), password: z.string().min(1).parse(password) }, z.null());
export async function listenConnections(onState: (state: ConnectionState) => void): Promise<UnlistenFn> {
  return listen(EVENTS.connections, (e) => onState(ConnectionState.parse(e.payload)));
}

/** The tray's API state and sandboxes. It is the app's own summary, so the shell only shows it. */
export const TrayStatus = z.object({
  api: z.enum(["checking", "connected", "unreachable"]),
  machines: z.array(z.object({ name: z.string().min(1), state: z.enum(["running", "paused"]) })),
});
export const setTrayStatus = (status: z.infer<typeof TrayStatus>) => call("tray_status", { status: TrayStatus.parse(status) }, z.null());

const TerminalId = z.number().int().positive();
export const ptyOpen = (args: { id: number; program: string; args: string[]; cwd?: string; cols: number; rows: number }) =>
  call("pty_open", { ...args, cwd: args.cwd ?? null }, z.null());
export const ptyWrite = (id: number, data: Uint8Array) => call("pty_write", { id: TerminalId.parse(id), data: Array.from(data) }, z.null());
export const ptyResize = (id: number, cols: number, rows: number) => call("pty_resize", { id: TerminalId.parse(id), cols: z.number().int().positive().parse(cols), rows: z.number().int().positive().parse(rows) }, z.null());
export const ptyClose = (id: number) => call("pty_close", { id: TerminalId.parse(id) }, z.null());

/** The bytes of a standard base64 string. */
export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Writes an error the page did not handle to the shell's log (desktop.log in the data folder). It never throws. */
export const logError = (message: string) => call("log_error", { message: z.string().parse(message) }, z.null()).catch(() => undefined);

export interface PtyHandlers {
  onData: (id: number, data: Uint8Array) => void;
  onExit: (id: number, code: number | null) => void;
}

export async function listenPty(handlers: PtyHandlers): Promise<UnlistenFn[]> {
  const data = await listen(EVENTS.ptyData, (e) => {
    const d = PtyData.parse(e.payload);
    handlers.onData(d.id, fromBase64(d.data));
  });
  const exit = await listen(EVENTS.ptyExit, (e) => {
    const x = PtyExit.parse(e.payload);
    handlers.onExit(x.id, x.code);
  });
  return [data, exit];
}

/** The sandbox the tray menu picked. */
export const listenSelectMachine = (onSelect: (name: string) => void): Promise<UnlistenFn> =>
  listen(EVENTS.tray, (e) => onSelect(SelectMachine.parse(e.payload)));

/**
 * Opens a web link in its app, and a link of one of the `schemes` a paired ADE names (its pairing link, from GET /ades). Only those schemes
 * are sent; the webview cannot open one by itself.
 */
export const openExternal = (url: string, schemes: readonly string[] = []) => {
  const allowed = new Set(["https", "http", ...schemes]);
  return openUrl(z.string().url().refine((u) => allowed.has(new URL(u).protocol.slice(0, -1)), "not a link this app opens").parse(url));
};
