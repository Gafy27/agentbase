// The one place the app names things: providers, agents, connectors, ADEs, and the timing it uses. No other file names them. Hosts and
// ports are not here: the Rust shell reads them from config.json (src-tauri/src/config.rs).

/** The sandbox providers a machine can run on, as the server names them (src/sandbox/index.ts). */
export const SANDBOX_PROVIDERS = ["e2b", "daytona", "instabox", "freestyle"] as const;
/** A device is a computer the owner runs the daemon on (docs/device-sandboxes.md). */
export const DEVICE_PROVIDER = "device";
/** Machine kinds the server reports; the create form offers the sandbox providers and the device. */
export const MACHINE_PROVIDERS = [...SANDBOX_PROVIDERS, DEVICE_PROVIDER] as const;

/** Each agent the app signs in to: its name on the API, its CLI binary (`agentbase login <binary>`), and the login provider it stores under. */
export const AGENTS = [
  { name: "claude-code", label: "Claude Code", binary: "claude", provider: "anthropic", apiKey: false },
  { name: "codex", label: "Codex", binary: "codex", provider: "openai", apiKey: true },
  { name: "grok", label: "Grok", binary: "grok", provider: "xai", apiKey: false },
] as const;
export type AgentEntry = (typeof AGENTS)[number];

/** The repository connectors shown on the Repositories view, by their connector names (src/connectors/*\/definition.ts). */
export const REPO_CONNECTORS = ["github", "bitbucket"] as const;

/** The name of the agentbase command the terminals run (src/cli/bin.ts). */
export const CLI_COMMAND = "agentbase";
/** The Node.js executable that runs the ADE module from the source tree. */
export const NODE_COMMAND = "node";
/** The ADE module, relative to the agentbase repository named in desktop.json. */
export const ADE_MODULE = "apps/ade/cli.ts";
/** The settings file in the data folder that names the agentbase source tree. */
export const DESKTOP_SETTINGS_FILE = "desktop.json";

/** An ADE the app opens on a machine. `herdr` runs the ADE module; `t3code` is connected through the ACP adapter instead. */
export const ADES = [
  { name: "herdr", label: "Herdr", kind: "terminal" },
  { name: "t3code", label: "T3 Code", kind: "acp" },
] as const;

/** The ACP client profile T3 Code uses (src/acp/profiles/t3code.ts), and the permission card it starts with. */
export const ACP_PROFILE = { id: "t3code", permissions: "ask" } as const;

/** How often the machines and the API state refresh (the tray and the Machines view). */
export const POLL_MS = 5000;
/** How many terminal columns and rows a new terminal starts with, before the view measures itself. */
export const TERMINAL_SIZE = { cols: 100, rows: 30 } as const;
/** The Tauri event names the shell emits (src-tauri/src). */
export const EVENTS = { tray: "select-machine", streamChunk: "api-stream", streamEnd: "api-stream-end", ptyData: "pty-data", ptyExit: "pty-exit" } as const;
