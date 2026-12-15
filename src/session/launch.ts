// The launch planner, for one user's machine. It wires the user's tool connections into the harness: a placeholder per connection
// (minted for the session, so the gateway knows the caller and which session it serves), the gateway addresses, and the permissions. The model login is not here:
// it is placed in the sandbox by src/agents/login.ts, and the launch only names where the agent finds it.

import { z } from "zod";
import type { Hooks, SandboxFile, ToolConnection, ToolServer } from "../gateway/definition.ts";
import { open } from "../credentials/vault.ts";
import { envOf } from "../gateway/config.ts";
import { registry } from "../gateway/registry.ts";
import { assembleGitSandbox, type GitBinding } from "../connectors/git/sandbox.ts";
import { gitProvider, isGitProvider } from "../connectors/git/registry.ts";
import { quote } from "../sandbox/adapter.ts";
import type { AgentProvider, HarnessSpec, Launch } from "../agents/agent.ts";
import { mintPlaceholder, usableToolConnections, type Db } from "../storage/store.ts";
import { DEFAULT_PERMISSIONS } from "./defaults.ts";

/** The settings the planner reads: the connector settings (the gateway addresses), as the gateway config names them. */
export interface LaunchConfig { tools: { env: Record<string, unknown> }; secret: Buffer }

export const LaunchInput = z.object({
  user: z.uuid(),
  machine: z.uuid(),
  /** The agent session the launch is for. Its placeholders are deleted when it ends (gateway/sessions.ts). */
  session: z.uuid(),
  /** The agent the launch runs (src/agents/registry.ts). */
  agent: z.string().min(1),
  model: z.string().min(1),
  /** The directory the login is placed in, which the CLI reads from. */
  config_dir: z.string().min(1),
});
export type LaunchInput = z.infer<typeof LaunchInput>;

export interface LaunchPlan {
  /** Connector placeholders and gateway addresses. Never a credential. */
  env: Record<string, string>;
  spec: HarnessSpec;
  /** Files the sandbox needs before the harness runs (the GitHub helpers and token file), and the directories to put first on its PATH. */
  files: SandboxFile[];
  path: string[];
  /** Files in the sandbox's system (/etc, /usr/local/bin), placed as root; a sandbox without root keeps going without them. */
  systemFiles: SandboxFile[];
  /** What was wired and what was skipped, for the CLI to show. */
  notices: string[];
}

/**
 * The connections the user's machine uses: each connector with a default, each with a usable connection the definition covers. A connector
 * whose definition says `one` uses one connection; any other is named as skipped. A connector not enabled on this service is skipped and named.
 */
async function planTools(db: Db, cfg: LaunchConfig, user: string) {
  const planned: { name: string; address: string; connection: ToolConnection; scope: unknown; hooks: Hooks; key?: string }[] = [];
  const notices: string[] = [];
  for (const def of registry) {
    if (!def.options || def.defaults === undefined) continue;
    // A connector with no host is given directly (no gateway address), so it is always enabled.
    const address = def.host === undefined ? "" : cfg.tools.env[def.host];
    if (typeof address !== "string") {
      notices.push(`${def.name}: skipped, not enabled on this service`);
      continue;
    }
    const hooks = def.hooks(envOf(def, cfg.tools.env));
    const canonical = hooks.options!(def.defaults);
    const candidates = usableToolConnections(db, user, def.name);
    const reasons: string[] = [];
    const covering: { connection: ToolConnection; scope: unknown }[] = [];
    for (const connection of candidates) {
      // A direct connector's key goes to the sandbox, so a connection with none (one made before it was direct) cannot be used.
      if (def.credential === "direct" && !connection.sealed) {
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
      // A direct connector's key is opened here, for the sandbox only; the gateway never sees it.
      const key = def.credential === "direct" && c.connection.sealed ? open(cfg.secret, Buffer.from(c.connection.sealed)) : undefined;
      planned.push({ name: def.name, address, connection: c.connection, scope: c.scope, hooks, key });
    }
    notices.push(`${def.name}: connected, ${chosen.length} ${def.unit ?? "connection"}${chosen.length === 1 ? "" : "s"}`);
  }
  return { planned, notices };
}

/** Plans one launch for the user's machine. Each connection gets its own placeholder, bound to the machine. */
export async function planLaunch(db: Db, cfg: LaunchConfig, input: LaunchInput): Promise<LaunchPlan> {
  const { planned, notices } = await planTools(db, cfg, input.user);
  const env: Record<string, string> = {};
  const files: SandboxFile[] = [];
  const path: string[] = [];
  const systemFiles: SandboxFile[] = [];
  const servers: ToolServer[] = [];
  const gitBindings: GitBinding[] = [];
  for (const tool of planned) {
    const placeholder = mintPlaceholder(db, input.user, input.machine, tool.name, tool.connection.id, tool.scope, input.session);
    const given = { address: tool.address, placeholder, connection: tool.connection, scope: tool.scope, session: input.session, key: tool.key };
    // Git forges share one helper and one gitconfig, assembled once below for every forge, so hosts never overwrite each other.
    // A forge's own environment (Bitbucket's API key and URL) still comes from its hooks.
    if (isGitProvider(tool.name)) {
      if (tool.key === undefined) throw new Error(`${tool.name}: the connection's token was not opened`);
      const provider = gitProvider(tool.name)!;
      gitBindings.push({ provider, token: tool.key, details: tool.connection.details });
      Object.assign(env, tool.hooks.sandbox?.(given) ?? {});
      servers.push(...(tool.hooks.servers?.({ address: tool.address, placeholder, connection: tool.connection }) ?? []));
      continue;
    }
    Object.assign(env, tool.hooks.sandbox?.(given) ?? {});
    const extra = tool.hooks.sandboxFiles?.(given);
    if (extra) {
      files.push(...extra.files);
      path.push(...extra.path);
    }
    systemFiles.push(...(tool.hooks.systemFiles?.(given) ?? []));
    servers.push(...(tool.hooks.servers?.({ address: tool.address, placeholder, connection: tool.connection }) ?? []));
  }
  if (gitBindings.length > 0) {
    const git = assembleGitSandbox(gitBindings);
    Object.assign(env, git.env);
    files.push(...git.files);
    path.push(...git.path);
    systemFiles.push(...git.systemFiles);
  }
  const base: HarnessSpec = {
    run: { agent: input.agent, model: { id: input.model } },
    instructions: [],
    mcp_servers: [],
    permissions: DEFAULT_PERMISSIONS,
  };
  // The servers are wired in, and each one's tools are allowed. The spec's deny rules still apply.
  const spec: HarnessSpec = {
    ...base,
    mcp_servers: servers,
    permissions: { ...base.permissions, allow: [...base.permissions.allow, ...servers.map((s) => ({ tool: `mcp__${s.name}`, match: null }))] },
  };
  return { env, spec, files, path, systemFiles, notices };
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
