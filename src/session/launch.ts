// The launch planner (P18.1), for one user's machine. It wires the user's tool connections into the harness: a placeholder per connection
// (minted for the machine, so the gateway knows the caller), the gateway addresses, and the permissions. The model login is not here:
// it is placed in the sandbox by src/claude/login.ts, and the launch only names where Claude Code finds it.

import { z } from "zod";
import type { Hooks, ToolConnection, ToolServer } from "../gateway/definition.ts";
import { envOf } from "../gateway/config.ts";
import { registry } from "../gateway/registry.ts";
import { quote } from "../sandbox/adapter.ts";
import type { HarnessSpec, Launch } from "../harness/spec.ts";
import type { HarnessAdapter } from "../ports.ts";
import { mintPlaceholder, usableToolConnections, type Db } from "../storage/store.ts";
import { DEFAULT_PERMISSIONS } from "./defaults.ts";

/** The settings the planner reads: the connector settings (the gateway addresses), as the gateway config names them. */
export interface LaunchConfig { tools: { env: Record<string, unknown> } }

export const LaunchInput = z.object({
  user: z.uuid(),
  machine: z.uuid(),
  model: z.string().min(1),
  /** The directory the login is placed in, which the CLI reads from. */
  config_dir: z.string().min(1),
});
export type LaunchInput = z.infer<typeof LaunchInput>;

export interface LaunchPlan {
  /** Connector placeholders and gateway addresses. Never a credential (L1). */
  env: Record<string, string>;
  spec: HarnessSpec;
  /** What was wired and what was skipped, for the CLI to show. */
  notices: string[];
}

/**
 * The connections the user's machine uses: each connector with a default, each with a usable connection the definition covers. A connector
 * whose definition says `one` uses one connection; any other is named as skipped. A connector not enabled on this service is skipped and named.
 */
async function planTools(db: Db, cfg: LaunchConfig, user: string) {
  const planned: { name: string; address: string; connection: ToolConnection; scope: unknown; hooks: Hooks }[] = [];
  const notices: string[] = [];
  for (const def of registry) {
    if (!def.options || def.defaults === undefined) continue;
    const address = def.host ? cfg.tools.env[def.host] : undefined;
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
      const covered = hooks.covers!(connection, canonical);
      if ("scope" in covered) covering.push({ connection, scope: covered.scope });
      else reasons.push(covered.reason);
    }
    const chosen = def.perTurn === "all" ? covering : covering.slice(0, 1);
    if (chosen.length === 0) {
      notices.push(`${def.name}: skipped, ${candidates.length ? reasons[0] : "no connection"}`);
      continue;
    }
    for (const c of chosen) planned.push({ name: def.name, address, connection: c.connection, scope: c.scope, hooks });
    notices.push(`${def.name}: connected, ${chosen.length} ${def.unit ?? "connection"}${chosen.length === 1 ? "" : "s"}`);
  }
  return { planned, notices };
}

/** Plans one launch for the user's machine. Each connection gets its own placeholder, bound to the machine (P19.2 D1). */
export async function planLaunch(db: Db, cfg: LaunchConfig, input: LaunchInput): Promise<LaunchPlan> {
  const { planned, notices } = await planTools(db, cfg, input.user);
  const env: Record<string, string> = {};
  const servers: ToolServer[] = [];
  for (const tool of planned) {
    const placeholder = mintPlaceholder(db, input.user, input.machine, tool.name, tool.connection.id, tool.scope);
    Object.assign(env, tool.hooks.sandbox?.({ address: tool.address, placeholder, connection: tool.connection, scope: tool.scope }) ?? {});
    servers.push(...(tool.hooks.servers?.({ address: tool.address, placeholder, connection: tool.connection }) ?? []));
  }
  const base: HarnessSpec = {
    run: { harness: "claude-code", model: { id: input.model } },
    instructions: [],
    mcp_servers: [],
    permissions: DEFAULT_PERMISSIONS,
  };
  // The servers are wired in, and each one's tools are allowed. The spec's deny rules still apply (P15.1 D6).
  const spec: HarnessSpec = {
    ...base,
    mcp_servers: servers,
    permissions: { ...base.permissions, allow: [...base.permissions.allow, ...servers.map((s) => ({ tool: `mcp__${s.name}`, match: null }))] },
  };
  return { env, spec, notices };
}

/** The command a sandbox runs: the plan's environment, then the adapter's command for the launch. */
export const launchCommand = (adapter: HarnessAdapter, plan: LaunchPlan, launch: Launch): string => {
  const env = Object.entries(plan.env).map(([name, value]) => `${name}=${quote(value)}`).join(" ");
  return [env, adapter.command(plan.spec, launch)].filter(Boolean).join(" ");
};
