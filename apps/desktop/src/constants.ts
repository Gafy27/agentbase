// The names the app uses: sandbox providers, agents, repository connectors, and the few commands and timings it needs. ADEs are the
// records in apps/ade/ades.ts. Hosts and ports are read from config.json by the shell (src-tauri/src/config.rs).

/** The sandbox providers, as the server names them (src/sandbox/index.ts). */
export const SANDBOX_PROVIDERS = ["e2b", "daytona", "instabox", "freestyle", "agent37", "boxd", "boat", "vercel"] as const;
/** A computer running the daemon. The server lists these machines, but the app does not create them. */
export const DEVICE_PROVIDER = "device";
export const MACHINE_PROVIDERS = [...SANDBOX_PROVIDERS, DEVICE_PROVIDER] as const;

/** The agents that sign in with a subscription: the API name, the CLI binary (`agentbase login <binary>`), and the login provider. */
export const AGENTS = [
  { name: "claude-code", label: "Claude Code", binary: "claude", provider: "anthropic" },
  { name: "codex", label: "Codex", binary: "codex", provider: "openai" },
  { name: "grok", label: "Grok", binary: "grok", provider: "xai" },
] as const;
export type AgentEntry = (typeof AGENTS)[number];

/** The repository connectors, by their connector names (src/connectors/*\/definition.ts). */
export const REPO_CONNECTORS = ["github", "gitlab", "bitbucket"] as const;

export const CLI_COMMAND = "agentbase";
export const NODE_COMMAND = "node";
/** The ADE module, relative to the agentbase repository named in desktop.json. */
export const ADE_MODULE = "apps/ade/cli.ts";

/** How often the sandboxes and the API state refresh. */
export const POLL_MS = 5000;
/** Terminal size before the view measures itself. */
export const TERMINAL_SIZE = { cols: 100, rows: 24 } as const;
/** The Tauri event names the shell emits (src-tauri/src). */
export const EVENTS = { tray: "select-machine", ptyData: "pty-data", ptyExit: "pty-exit" } as const;
