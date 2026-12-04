// The tool connections one turn gets (P12.1 D4, D5, D6, D13; P14.1 D5, D6; P15.2 D9). They are chosen before any sandbox is made. A
// connector with no usable connection is skipped and named in a notice; it does not fail the turn. Each connection that is wired gets
// a placeholder, and the environment carries only placeholders and gateway addresses (L1). No connector is named here: each one's
// definition says what it covers and what its sandbox holds.

import type { Connectors } from "../agent-spec/index.ts";
import { envOf } from "../gateway/config.ts";
import type { Hooks, ToolServer } from "../gateway/definition.ts";
import type { HarnessSpec } from "../harness/spec.ts";
import { registry } from "../gateway/registry.ts";
import { usableToolConnections, type Db, type ToolConnection } from "../storage/store.ts";

/** The worker's env: the keys its connectors' definitions give the worker role (P15.2 D7). */
export interface ToolSettings { env: Record<string, unknown> }

/** One connector a turn uses. `address` is the gateway address the sandbox is pointed at for it. */
export interface PlannedTool { name: string; address: string; connection: ToolConnection; scope: unknown; hooks: Hooks }

/**
 * The connectors a turn wires in. `wanted` is the automation's list, which only narrows what the person can use, or the default of every
 * connector. A connector whose definition says `one` uses one connection per turn, and any other is named as skipped; `all` wires every
 * usable connection, each with its own placeholder (P15.1 D3). A shared sandbox uses org connections only (D4). `inherit` is set when no
 * automation names its connectors: the turn then takes what each connection allows.
 */
export async function planTools(db: Db, tools: ToolSettings, wanted: Connectors, org: string, user: string | null, shared: boolean,
  inherit = false): Promise<{ planned: PlannedTool[]; notices: string[] }> {
  const planned: PlannedTool[] = [];
  const notices: string[] = [];
  const asks = wanted as Record<string, unknown>;

  for (const def of registry) {
    const options = asks[def.name];
    if (options === undefined || !def.options) continue;
    const address = def.host ? tools.env[def.host] : undefined;
    if (typeof address !== "string") {
      notices.push(`${def.name}: skipped, not enabled on this service`);
      continue;
    }
    const hooks = def.hooks(envOf(def, tools.env));
    const canonical = hooks.options!(options);
    const candidates = await usableToolConnections(db, org, user, def.name, shared);
    const reasons: string[] = [];
    const covering: { connection: ToolConnection; scope: unknown }[] = [];
    for (const connection of candidates) {
      const covered = hooks.covers!(connection, canonical, inherit);
      if ("scope" in covered) covering.push({ connection, scope: covered.scope });
      else reasons.push(covered.reason);
    }
    const chosen = def.perTurn === "all" ? covering : covering.slice(0, 1);
    if (chosen.length === 0) {
      notices.push(`${def.name}: skipped, ${candidates.length ? reasons[0] : "no connection"}`);
      continue;
    }
    for (const c of chosen) planned.push({ name: def.name, address, connection: c.connection, scope: c.scope, hooks });
    if (def.perTurn === "all") {
      notices.push(`${def.name}: connected, ${chosen.length} ${def.unit ?? "connection"}${chosen.length === 1 ? "" : "s"}`);
      continue;
    }
    const access = (chosen[0]!.scope as { access?: string }).access;
    const others = candidates.length - 1;
    notices.push(`${def.name}: connected${access ? ` (${access})` : ""}${others ? `, ${others} more skipped (one ${def.unit} per turn)` : ""}`);
  }
  return { planned, notices };
}

/**
 * The environment one planned tool gives the sandbox, with its placeholder (L1). What a sandbox holds is the connector's to say: its
 * hook returns variables that name a placeholder and an address, never a credential.
 */
export const toolEnv = (tool: PlannedTool, placeholder: string): Record<string, string> =>
  tool.hooks.sandbox?.({ address: tool.address, placeholder, connection: tool.connection, scope: tool.scope }) ?? {};

/** The servers a harness is given for one planned connection (P15.1 D6): its gateway address and placeholder, and nothing else. */
export const toolServers = (tool: PlannedTool, placeholder: string): ToolServer[] =>
  tool.hooks.servers?.({ address: tool.address, placeholder, connection: tool.connection }) ?? [];

/** The harness spec with the servers wired in and each one's tools allowed. A deny rule the automation set still applies (P15.1 D6). */
export const withServers = (spec: HarnessSpec, servers: ToolServer[]): HarnessSpec => ({
  ...spec,
  mcp_servers: [...spec.mcp_servers, ...servers],
  permissions: { ...spec.permissions, allow: [...spec.permissions.allow, ...servers.map((s) => ({ tool: `mcp__${s.name}`, match: null }))] },
});

const GIT_CONFIG_PAIR = /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/;
/**
 * Adds one connector's environment to the sandbox's. Git reads its settings from GIT_CONFIG_COUNT and numbered pairs, so two connectors
 * that each set those would overwrite each other: a connector's pairs are numbered after the ones already set, and the count grows.
 */
export function mergeEnv(into: Record<string, string>, add: Record<string, string>): Record<string, string> {
  const base = Number(into.GIT_CONFIG_COUNT ?? 0);
  for (const [key, value] of Object.entries(add)) {
    const pair = GIT_CONFIG_PAIR.exec(key);
    if (pair) into[`GIT_CONFIG_${pair[1]}_${base + Number(pair[2])}`] = value;
    else if (key !== "GIT_CONFIG_COUNT") into[key] = value;
  }
  if (add.GIT_CONFIG_COUNT !== undefined) into.GIT_CONFIG_COUNT = String(base + Number(add.GIT_CONFIG_COUNT));
  return into;
}
