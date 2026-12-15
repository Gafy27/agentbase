// The one shape every agent provider is written to (src/agents/<name>/index.ts, listed in registry.ts). The session code, the API, the CLI and
// the local runner reach an agent only through this file and the registry. The config default and the storage migration name one agent.

import { z } from "zod";
import type { ModelProvider } from "../credentials/credentials.ts";
import type { Credential } from "./proxy.ts";
import type { PermissionMode } from "../agent/approvals.ts";
import type { NewEvent, ToolKind } from "../agent/events.ts";

/** The spec an agent is launched from (P3.2): the model, the instructions, the MCP servers and the tool permissions. */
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
 * P18.1 D4: one launch of an agent. A turn has a prompt and may resume a conversation. An interactive session has no prompt; it names its
 * conversation, new or resumed. A union, so a turn cannot be built without a prompt and an interactive launch cannot carry one.
 */
export type Launch =
  | { mode: "turn"; prompt: string; resumeId: string | null }
  /**
   * P21.3: one headless run whose prompt is read from `promptFile` (a shell word), not passed on the command line. Claude Code only.
   * `configDir` is the shell word for the directory this session's login is in (src/agents/paths.ts).
   */
  | {
      mode: "headless"; promptFile: string; harnessSession: HarnessSession; configDir: string;
      /** P21.4: what the session may do without asking, and the hook that asks for the rest (null when the policy asks nothing). */
      policy: PermissionMode; approval: { command: string; timeoutSeconds: number } | null;
    }
  /** `configDir` is the shell word for the directory this session's login is in (src/agents/paths.ts). */
  | { mode: "interactive"; harnessSession: HarnessSession; configDir: string };

/** The conversation a launch runs in: its id, and whether it resumes an existing conversation rather than starting one. */
export interface HarnessSession { id: string; resume: boolean }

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
}

/** How a run's proxy reaches one agent's upstream (P19.2). The one upstream and the one header a credential goes in are fixed per agent. */
export interface AgentProxy {
  /** The one upstream the proxy forwards to (X3). */
  upstream: string;
  /** The paths the proxy serves when the config names none. Every other path is refused. */
  paths: string[];
  /** The variable the agent reads its base URL from, and the value it is given for the proxy's origin (http://127.0.0.1:port). */
  baseUrlEnv: string;
  baseUrl(origin: string): string;
  /** The variable the agent reads its placeholder key from. */
  keyEnv: string;
  /** The one header a real credential goes in, as the upstream reads it. */
  auth(credential: Credential): [string, string];
}

/** What a local run needs to start the agent in its terminal (src/local). */
export interface LocalRun {
  /** The proxy's origin as the sandbox's loopback sees it, e.g. http://127.0.0.1:8787. */
  origin: string;
  /** The placeholder key the sandbox's agent is given. It is not a secret: the real credential stays on this computer. */
  key: string;
  model: string;
}

/**
 * What a headless agent's runs need from the core (P21.3, P21.4): which tools a policy runs without asking, the ACP kind of each tool, and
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

export interface AgentProvider {
  /** The name the spec, the API and the CLI use: `claude-code`, `codex`, `grok`. */
  readonly name: string;
  /** The command the agent runs as, which the sandbox image must have on its PATH (src/sandbox/provision.ts). */
  readonly binary: string;
  /** The agent's config directory name, under `$HOME/.agentbase/native` in a sandbox. */
  readonly dir: string;
  /**
   * The agent's own home when nothing names another: the variable it reads its home from, and the default directory under $HOME. A service
   * ADE (T3) runs the agent with this home, and agentbase keeps the login there in step with the stored one (src/ades/logins.ts).
   */
  readonly home: { readonly env: string; readonly dir: string };
  /** The models this agent runs. The first is the default. */
  readonly models: readonly AgentModel[];
  /** The headless runs this agent makes (P21.3): a turn is one headless run with its prompt in a file. Null: interactive sessions only. */
  readonly headless: HeadlessRun | null;
  readonly login: AgentLogin;
  readonly proxy: AgentProxy;
  /** Files a new session's config dir starts from, copied in when absent (src/agents/seed.ts). */
  readonly templates?: URL;
  /** The shell command for one launch (src/session/launch.ts). */
  command(spec: HarnessSpec, launch: Launch): string;
  /**
   * The part of a local run's terminal command that is the agent's: its first-run answers, whether to continue a conversation, and the
   * launch with the proxy's origin and the placeholder key. The HOME and the wait for the relay are the run's (src/local/run.ts).
   */
  local(run: LocalRun): string;
}
