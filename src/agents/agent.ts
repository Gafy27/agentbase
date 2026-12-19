// The one shape every agent provider is written to (src/agents/<name>/index.ts, listed in registry.ts). The session code, the API and the CLI
// reach an agent only through this file and the registry. The config default and the storage migration name one agent.

import { z } from "zod";
import type { ModelProvider } from "../credentials/credentials.ts";
import type { PermissionMode } from "../agent/approvals.ts";
import type { NewEvent, ToolKind } from "../agent/events.ts";

/** The spec an agent is launched from: the model, the instructions, the MCP servers and the tool permissions. */
export const HarnessSpec = z.object({
  run: z.object({ agent: z.string().min(1), model: z.object({ id: z.string() }) }),
  instructions: z.array(z.object({ content: z.object({ text: z.string() }) })),
  mcp_servers: z.array(z.object({ name: z.string(), url: z.string(), headers: z.record(z.string(), z.string()) })),
  permissions: z.object({
    allow: z.array(z.object({ tool: z.string(), match: z.string().nullable() })),
    deny: z.array(z.object({ tool: z.string(), match: z.string().nullable() })),
  }),
});
export type HarnessSpec = z.infer<typeof HarnessSpec>;

export const instructionText = (spec: HarnessSpec) => spec.instructions.map((i) => i.content.text).join("\n\n");

/** A model id goes into a sandbox's shell command, so only plain id characters are allowed. */
export const ModelId = z.string().regex(/^[A-Za-z0-9._-]+$/);

/** A model an agent runs: the id the harness is started with, and the name a client shows for it. */
export const AgentModel = z.object({ id: ModelId, name: z.string().min(1) });
export type AgentModel = z.infer<typeof AgentModel>;

/** Whether a login is a subscription (the person's own plan) or an API key (an org's key). */
export const CredentialKind = z.enum(["subscription", "api-key"]);
export type CredentialKind = z.infer<typeof CredentialKind>;

/**
 * one launch of an agent. A turn has a prompt and may resume a conversation. An interactive session has no prompt; it names its
 * conversation, new or resumed. A union, so a turn cannot be built without a prompt and an interactive launch cannot carry one.
 */
export type Launch =
  | { mode: "turn"; prompt: string; resumeId: string | null }
  /**
   * one headless run whose prompt is read from `promptFile` (a shell word), not passed on the command line. Claude Code only.
   * `configDir` is the shell word for the directory this session's login is in (src/agents/paths.ts).
   */
  | {
      mode: "headless"; promptFile: string; harnessSession: HarnessSession; configDir: string;
      /** what the session may do without asking, and the hook that asks for the rest (null when the policy asks nothing). */
      policy: PermissionMode; approval: { command: string; timeoutSeconds: number } | null;
    }
  /** `configDir` is the shell word for the directory this session's login is in (src/agents/paths.ts). */
  | { mode: "interactive"; harnessSession: HarnessSession; configDir: string };

/** The conversation a launch runs in: its id, and whether it resumes an existing conversation rather than starting one. */
export interface HarnessSession { id: string; resume: boolean }

/** A file an agent reads its own config from, placed in the session's config dir before the launch. */
export interface AgentConfigFile { name: string; content: string }

/** The model login an agent runs on. It is stored sealed under `provider`, and placed in the agent's config dir as `file`. */
export interface AgentLogin {
  /** The provider the login is stored under (the subscriptions table, and the local store's model credential). */
  provider: ModelProvider;
  /** The login file's name in the agent's config dir. */
  file: string;
  /** Parses a login file, as the computer or the sandbox has it. Throws when it is not this agent's form. */
  parse(text: string): unknown;
  /** The token that a refresh keeps the same. A stored login whose token changed was refreshed in the sandbox. */
  tokenOf(text: string): string;
  /** The login on this computer, as the agent keeps it. Throws, with the message the person sees, when there is none. */
  local(): string;
  /** The login file for an API key (`login <agent> --api-key`). Absent when the agent's login file cannot hold one. */
  fromApiKey?(key: string): string;
  /** The kind of a pasted secret, or null when this agent's login does not take it. */
  kindOf(secret: string): CredentialKind | null;
  /** Shown, and accepted, before a pasted secret is stored. Absent when the provider asks for none. */
  terms?: string;
  /** Whether the login's sign-in token is close enough to its expiry that it should be refreshed now. Absent when the login cannot be refreshed. */
  refreshDue?(text: string, now: number, marginMs: number): boolean;
  /** Trades the login's refresh token for a new login file, which replaces the stored one. Throws when the login can no longer be refreshed. */
  refresh?(text: string, now: Date): Promise<string>;
}



/**
 * What a headless agent's runs need from the core: which tools a policy runs without asking, the ACP kind of each tool, and
 * how one run's output becomes events. An agent with no headless runs has `headless: null`.
 */
export interface HeadlessRun {
  /** The tools the policy runs without a round trip to the client. Null when it asks nothing (bypass), so no approval hook runs. */
  allowedWithoutAsking(policy: PermissionMode): readonly string[] | null;
  /** The ACP kind of a tool, by the name this agent gives it in its output. */
  toolKind(name: string): ToolKind;
  /** A new normalizer for one run: each line of the run's output in, the events it makes out. */
  normalizer(): (line: string) => NewEvent[];
}

/** One MCP server as an agent's default home holds it: its URL, and the headers that carry the credential. */
export interface HomeMcpServer { url: string; headers: Record<string, string> }

/**
 * The agent's user-scope MCP servers in its default home (`$HOME/<home.dir>` on a service ADE's sandbox): the file they are kept in, where
 * the servers sit in it, and the shape one server is written in. The merge that keeps the file's other content is shared (src/agents/home-mcp.ts);
 * an agent gives only these facts. `json`: `path` is the object key path in the file; `toml`: `path` is the table path.
 */
export type HomeMcp =
  | { format: "json"; file: string; path: readonly string[]; entry(server: HomeMcpServer): Record<string, unknown> }
  | { format: "toml"; file: string; path: readonly string[]; entry(server: HomeMcpServer): Record<string, unknown> };

export interface AgentProvider {
  /** The name the spec, the API and the CLI use: `claude-code`, `codex`, `grok`. */
  readonly name: string;
  /** The name people read, in clients such as the desktop app: `Claude Code`, `Codex`, `Grok`. */
  readonly label: string;
  /** The command the agent runs as, which the sandbox image must have on its PATH (src/sandbox/provision.ts). */
  readonly binary: string;
  /** The agent's config directory name, under `$HOME/.agentbase/native` in a sandbox. */
  readonly dir: string;
  /**
   * The agent's own home when nothing names another: the variable it reads its home from, and the default directory under $HOME. A service
   * ADE runs the agent with this home, and agentbase keeps the login there in step with the stored one (src/ades/logins.ts).
   */
  readonly home: { readonly env: string; readonly dir: string };
  /** The models this agent runs. The first is the default. */
  readonly models: readonly AgentModel[];
  /** The headless runs this agent makes: a turn is one headless run with its prompt in a file. Null: interactive sessions only. */
  readonly headless: HeadlessRun | null;
  readonly login: AgentLogin;
  /** Files a new session's config dir starts from, copied in when absent (src/agents/seed.ts). */
  readonly templates?: URL;
  /**
   * The file that carries the box's MCP servers into the agent, written into the session's config dir before the launch. The credential is
   * in this file and never on a command line. Absent: the agent takes no MCP servers from agentbase (a launch with tools then says so).
   */
  mcpFile?(servers: HarnessSpec["mcp_servers"]): AgentConfigFile;
  /**
   * The agent's user-scope MCP servers in its default home, where a service ADE runs it (src/ades/mcp.ts keeps the box's entry there). Absent:
   * the agent takes no tools from agentbase in a service ADE, and the sync says so.
   */
  homeMcp?: HomeMcp;
  /** The shell command for one launch (src/session/launch.ts). */
  command(spec: HarnessSpec, launch: Launch): string;
}
