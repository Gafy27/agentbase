// Every value the webview reads from the shell is checked here with zod before the app uses it. The API's shapes are the contract's
// (src/contract/), not these: the API client (src/api/client.ts) parses each reply with the contract's shape for its route.

import { z } from "zod";

/** The `api_call` reply from the shell: the status, and the JSON body (null when there is none). */
export const ApiReply = z.object({ status: z.number().int(), body: z.unknown() });
export type ApiReply = z.infer<typeof ApiReply>;

/** The shell's `pty-data` and `pty-exit` events. */
/** The shell's `pty-data` event: a terminal's output, in standard base64. */
export const PtyData = z.object({ id: z.number().int(), data: z.string().base64() });
export const PtyExit = z.object({ id: z.number().int(), code: z.number().nullable() });

/** The shell's `select-machine` event: the tray menu picked this sandbox. */
export const SelectMachine = z.string().min(1);

/** The desktop.json file: where the agentbase source tree is, for the ADE terminals. */
export const DesktopSettings = z.object({ agentbaseRepo: z.string().min(1) });

/**
 * Cloud mode as the shell reports it (src-tauri/src/cloud.rs). `local` is this computer's server; `cloud` is the signed-in account. No token
 * is in it, and the shell never sends one. `configured` says a cloud block is in desktop.json; `pending` says a browser sign-in is waiting.
 */
export const CloudState = z.object({
  mode: z.enum(["local", "cloud"]),
  configured: z.boolean(),
  pending: z.boolean(),
  email: z.string().nullable(),
  error: z.string().nullable(),
});
export type CloudState = z.infer<typeof CloudState>;

/** A server's name, as `server use` and servers.json name it (src/cli/servers.ts, src-tauri/src/servers.rs). */
export const ServerName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "a server name: lowercase letters, digits and dashes");

/** One server the app can use. `local` is this computer's server, which needs no sign-in, so `signedIn` is true for it. */
export const ServerInfo = z.object({ name: ServerName, url: z.url(), local: z.boolean(), signedIn: z.boolean() });
export type ServerInfo = z.infer<typeof ServerInfo>;

/**
 * The servers as the shell reports them (src-tauri/src/servers.rs): the list, the one in use, whether a browser sign-in is waiting, and why
 * the last one failed. No token is in it.
 */
export const ConnectionState = z.object({
  current: ServerName,
  servers: z.array(ServerInfo).min(1),
  pending: z.boolean(),
  error: z.string().nullable(),
});
export type ConnectionState = z.infer<typeof ConnectionState>;

/** The sign-in providers the Supabase project is set up with. */
export const CloudProvider = z.enum(["github", "google"]);
export type CloudProvider = z.infer<typeof CloudProvider>;
