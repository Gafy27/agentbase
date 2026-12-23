// The few names, commands and timings the app needs. Sandbox providers, agents and connectors are not listed here: the app reads them
// from the API (GET /sandbox-providers, GET /agents, GET /connectors), so a provider added to the server shows up with no app change.
// Hosts and ports are read from config.json by the shell (src-tauri/src/config.rs).

/** A computer running the daemon. The server lists these machines, but the app does not create them. */
export const DEVICE_PROVIDER = "device";

export const CLI_COMMAND = "agentbase";
export const NODE_COMMAND = "node";
/** The ADE module, relative to the agentbase repository named in desktop.json. */
export const ADE_MODULE = "apps/ade/cli.ts";

/** How often the sandboxes and the API state refresh. */
export const POLL_MS = 5000;
/** Terminal size before the view measures itself. */
export const TERMINAL_SIZE = { cols: 100, rows: 24 } as const;
/** The Tauri event names the shell emits (src-tauri/src). */
export const EVENTS = { tray: "select-machine", ptyData: "pty-data", ptyExit: "pty-exit", cloud: "cloud-state", connections: "connections" } as const;
