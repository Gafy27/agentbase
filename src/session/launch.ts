// The launch planner, for one user's machine. It wires the user's git and connector settings into the harness, and the box's tools as one
// MCP server entry (src/composio/box.ts, decided by the caller before the box starts). The model login is not here: it is placed in the
// sandbox by src/agents/login.ts, and the launch only names where the agent finds it.

import { z } from "zod";
import { envOf, type Hooks, type SandboxFile, type ToolConnection } from "../connectors/definition.ts";
import { open } from "../credentials/vault.ts";
import { registry } from "../connectors/registry.ts";
import { assembleGitSandbox, type GitBinding } from "../connectors/git/sandbox.ts";
import { gitProvider, isGitProvider } from "../connectors/git/registry.ts";
import { quote } from "../sandbox/adapter.ts";
import { agentNamed } from "../agents/registry.ts";
import type { AgentConfigFile, HarnessSpec } from "../agents/agent.ts";
import type { McpServerEntry } from "../composio/box.ts";
import { usableToolConnections, type Db } from "../storage/store.ts";
import { GITHUB_CONNECTOR, gitHubToken } from "../connectors/github/token.ts";
import { renewGitHubSignIns } from "../connectors/github/sign-in.ts";
import { DEFAULT_PERMISSIONS } from "./defaults.ts";

/** The settings the planner reads: the connector env (the addresses the hooks may read), and the key the vault seals with. */
export interface LaunchConfig { tools: { env: Record<string, unknown> }; secret: Buffer }

export const LaunchInput = z.object({
  user: z.uuid(),
  machine: z.uuid(),
  /** The agent session the launch is for. */
  session: z.uuid(),
  /** The agent the launch runs (src/agents/registry.ts). */
  agent: z.string().min(1),
  model: z.string().min(1),
  /** The directory the login is placed in, which the CLI reads from. */
  config_dir: z.string().min(1),
});
export type LaunchInput = z.infer<typeof LaunchInput>;

export interface LaunchPlan {
  /** Connector env: never a credential. */
  env: Record<string, string>;
  spec: HarnessSpec;
  /** Files the sandbox needs before the harness runs (the git helpers and token cache), and the directories to put first on its PATH. */
  files: SandboxFile[];
  path: string[];
  /** Files in the sandbox's system (/etc, /usr/local/bin), placed as root; a sandbox without root keeps going without them. */
  systemFiles: SandboxFile[];
  /** The agent's own config files (its MCP servers), placed in the session's config dir (the shell word, not a path). */
  configFiles: AgentConfigFile[];
  /** What was wired and what was skipped, for the CLI to show. */
  notices: string[];
}

interface Planned { name: string; connection: ToolConnection; scope: unknown; hooks: Hooks; key?: string }

/**
 * The connections the user's machine uses: each connector with a default, and each usable connection the definition covers. A connector
 * whose definition says `one` uses one connection; any other is named as skipped.
 */
function planConnectors(db: Db, cfg: LaunchConfig, user: string) {
  const planned: Planned[] = [];
  const notices: string[] = [];
  for (const def of registry) {
    if (!def.options || def.defaults === undefined) continue;
    const hooks = def.hooks(envOf(def, cfg.tools.env));
    const canonical = hooks.options!(def.defaults);
    const candidates = usableToolConnections(db, user, def.name);
    const reasons: string[] = [];
    const covering: { connection: ToolConnection; scope: unknown }[] = [];
    for (const connection of candidates) {
      // A key the sandbox is given must be sealed; a connection without one cannot be used.
      if (!connection.sealed) {
        reasons.push(`${connection.account} has no key; connect it again`);
        continue;
      }
      const covered = hooks.covers!(connection, canonical);
      if ("scope" in covered) covering.push({ connection, scope: covered.scope });
      else reasons.push(covered.reason);
    }
    const chosen = def.perTurn === "all" ? covering : covering.slice(0, 1);
    if (chosen.length === 0) {
      notices.push(`${def.name}: skipped, ${candidates.length ? reasons[0] : "no connection"}`);
      continue;
    }
    for (const c of chosen) {
      planned.push({ name: def.name, connection: c.connection, scope: c.scope, hooks, key: open(cfg.secret, Buffer.from(c.connection.sealed!)) });
    }
    notices.push(`${def.name}: connected, ${chosen.length} ${def.unit ?? "connection"}${chosen.length === 1 ? "" : "s"}`);
  }
  return { planned, notices };
}

/**
 * Plans one launch for the user's machine. Each git connection's token is placed for git and gh; a connector's hook may add env and files.
 * `tools` is the box's one MCP entry (McpServerEntry) when the person has enabled tools, or null. The agent gets its config file for it.
 */
export async function planLaunch(db: Db, cfg: LaunchConfig, input: LaunchInput, tools: McpServerEntry | null): Promise<LaunchPlan> {
  // A GitHub App sign-in near its end is renewed first, so the session starts with a token that lasts (src/connectors/github/sign-in.ts).
  const renewal = await renewGitHubSignIns(db, cfg.secret, input.user);
  const { planned, notices } = planConnectors(db, cfg, input.user);
  notices.push(...renewal);
  const env: Record<string, string> = {};
  const files: SandboxFile[] = [];
  const path: string[] = [];
  const systemFiles: SandboxFile[] = [];
  const gitBindings: GitBinding[] = [];
  for (const tool of planned) {
    const given = { connection: tool.connection, scope: tool.scope, session: input.session, key: tool.key };
    // Git forges share one helper and one gitconfig, assembled once below for every forge, so hosts never overwrite each other.
    // A forge's own environment (Bitbucket's API key and URL) still comes from its hooks.
    if (isGitProvider(tool.name)) {
      if (tool.key === undefined) throw new Error(`${tool.name}: the connection's token was not opened`);
      // In app mode a GitHub session gets an installation token of the App, not the person's own (src/connectors/github/token.ts).
      const token = tool.name === GITHUB_CONNECTOR ? (await gitHubToken(cfg.secret, tool.connection))?.token ?? tool.key : tool.key;
      gitBindings.push({ provider: gitProvider(tool.name)!, token, details: tool.connection.details });
      Object.assign(env, tool.hooks.sandbox?.(given) ?? {});
      continue;
    }
    Object.assign(env, tool.hooks.sandbox?.(given) ?? {});
    const extra = tool.hooks.sandboxFiles?.(given);
    if (extra) {
      files.push(...extra.files);
      path.push(...extra.path);
    }
    systemFiles.push(...(tool.hooks.systemFiles?.(given) ?? []));
  }
  if (gitBindings.length > 0) {
    const git = assembleGitSandbox(gitBindings);
    Object.assign(env, git.env);
    files.push(...git.files);
    path.push(...git.path);
    systemFiles.push(...git.systemFiles);
  }
  const servers = tools ? [tools] : [];
  if (tools) notices.push(`${tools.name}: connected, one MCP server`);
  const agent = agentNamed(input.agent);
  const configFiles = agent.mcpFile ? [agent.mcpFile(servers)] : [];
  const spec: HarnessSpec = {
    run: { agent: input.agent, model: { id: input.model } },
    instructions: [],
    mcp_servers: servers,
    // The server's tools are allowed. The spec's deny rules still apply.
    permissions: {
      ...DEFAULT_PERMISSIONS,
      allow: [...DEFAULT_PERMISSIONS.allow, ...servers.map((s) => ({ tool: `mcp__${s.name}`, match: null }))],
    },
  };
  return { env, spec, files, path, systemFiles, configFiles, notices };
}

/**
 * The plan's environment as shell `export` lines, with its PATH directories first. The sandbox writes it into a file before the launch
 * (src/session/interactive.ts), so no value is typed into the terminal or put on a process's argument list.
 */
export const envFile = (plan: LaunchPlan): string => {
  const lines = Object.entries(plan.env).map(([name, value]) => `export ${name}=${quote(value)}`);
  // The directories a connector puts first on PATH are expanded by the shell that sources the file, so the existing PATH is kept.
  if (plan.path.length > 0) lines.push(`export PATH=${plan.path.map((dir) => quote(dir)).join(":")}:"$PATH"`);
  return `${lines.join("\n")}\n`;
};

/** The command that writes a plan's files into the sandbox, each with its mode. Content goes as base64, so no quoting can break it. */
export const placeFiles = (files: SandboxFile[]): string => files.map((file) => {
  const dir = file.path.slice(0, file.path.lastIndexOf("/"));
  const content = Buffer.from(file.content).toString("base64");
  return `mkdir -p ${quote(dir)} && printf %s ${quote(content)} | base64 -d > ${quote(file.path)} && chmod ${file.mode} ${quote(file.path)}`;
}).join(" && ");
