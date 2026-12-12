// The launch planner (P18.1). One place builds what a harness runs with in a sandbox: the model and connector placeholders, the
// connectors, the memory server and the permissions. A turn and an interactive session both use it, so they get the same
// connectors and permissions (L3). The plan holds no credential (L1): placeholders and addresses only.

import { z } from "zod";
import type { ToolServer } from "../gateway/definition.ts";
import { quote } from "../sandbox/adapter.ts";
import { PROXIED } from "../harness/proxied.ts";
import { HarnessName, type HarnessSpec, type Launch } from "../harness/spec.ts";
import type { HarnessAdapter } from "../worker/ports.ts";
import { MEMORY_SERVER, memoryServer, MemoryConfig, prepareMemory } from "../memory/memory.ts";
import { mintPlaceholder, type Db } from "../storage/store.ts";
import { planTools, toolEnv, toolServers, withServers, type ToolSettings } from "../worker/gateway.ts";
import { DEFAULT_PERMISSIONS } from "./defaults.ts";

/** P18.1 D2: the message whose placeholders are minted. An interactive start creates its message first (P18.2 D1). */
export const LaunchInput = z.object({
  org: z.uuid(),
  session: z.uuid(),
  message: z.uuid(),
  user: z.uuid().nullable(),
  harness: HarnessName,
  model: z.string(),
  bot: z.uuid().nullable(),
  /** P5.1 D1: a shared sandbox takes org connections only (P14.1 D5). */
  shared: z.boolean(),
  /** The message text. Null for an interactive session, which has no message. */
  text: z.string().nullable(),
  brief: z.string().nullable(),
  harness_session_id: z.string().nullable(),
});
export type LaunchInput = z.infer<typeof LaunchInput>;

/** The settings the planner reads: where the model proxy is, the connector settings and the memory budgets (P17.2). */
export interface LaunchConfig { modelProxyUrl: string; tools: ToolSettings; memory: MemoryConfig }

export interface LaunchPlan {
  /** Model and connector placeholders and addresses (L1). */
  env: Record<string, string>;
  spec: HarnessSpec;
  /** Empty for an interactive session. */
  prompt: string;
  /** What was wired and what was skipped, for the session to read (P14.1 D5). */
  notices: string[];
  /** The connections in use. The caller writes this under its own action name. */
  audit: { connections: { connector: string; connection: string; scope: "personal" | "org" }[] };
}

/** P9.1 D3: why a launch is refused when nothing can pay for it. Turns and interactive sessions say the same thing. */
export const noPayerReason = (provider: string) =>
  `no subscription or org key: run agentbase login claude, or ask an owner or admin to add the org's ${provider} key`;

/**
 * Plans one launch. Throws for a harness with no model credential (P10.1 D5), so the caller refuses that before it gets here (P18.2 D1).
 * The payer check stays with the caller (P9.1 D3).
 */
export async function planLaunch(db: Db, cfg: LaunchConfig, input: LaunchInput): Promise<LaunchPlan> {
  const proxied = PROXIED[input.harness];
  if (!proxied) throw new Error(`${input.harness} has no model credential`);
  // P12.1 D4, D5, P14.1 D5: the connections are chosen before any placeholder is minted. One that is missing is skipped and named.
  const { planned: tools, notices } = await planTools(db, cfg.tools, input.org, input.user, input.shared);

  // P10.1 D3, P12.1 D3: each connector gets its own placeholder for this message. The environment never holds a credential.
  const env: Record<string, string> = proxied.env(cfg.modelProxyUrl, await mintPlaceholder(db, input.message, input.user, proxied.provider));
  const servers: ToolServer[] = [];
  for (const tool of tools) {
    const placeholder = await mintPlaceholder(db, input.message, input.user, tool.name, tool.connection.id, tool.scope);
    Object.assign(env, toolEnv(tool, placeholder));
    servers.push(...toolServers(tool, placeholder));
  }
  // P17.2 D3, D4, D5: a bot's turn with a known sender gets its memory: the snapshot as instructions, the recall in the message,
  // and the memory tools when the gateway serves them. The memory placeholder is a header, not an environment variable (P18.1 D3).
  const memory = input.user && input.bot
    ? await prepareMemory(db, cfg.memory, { session_id: input.session, harness_session_id: input.harness_session_id, text: input.text ?? "", org: input.org, user: input.user, bot: input.bot })
    : null;
  if (memory && cfg.memory.AGENTBASE_MEMORY_URL) {
    servers.push(memoryServer(cfg.memory.AGENTBASE_MEMORY_URL, await mintPlaceholder(db, input.message, input.user, MEMORY_SERVER)));
  }

  const spec: HarnessSpec = {
    run: { harness: input.harness, model: { id: input.model } },
    instructions: memory?.system ? [{ content: { text: memory.system } }] : [],
    mcp_servers: [],
    permissions: DEFAULT_PERMISSIONS,
  };
  return {
    env,
    spec: withServers(spec, servers),
    // P17.3 D3, D5: a new epoch's brief opens its first turn, before the recall.
    prompt: `${input.brief ?? ""}${memory?.recall ?? ""}${input.text ?? ""}`,
    notices,
    audit: { connections: tools.map((t) => ({ connector: t.name, connection: t.connection.id, scope: t.connection.user_id ? "personal" : "org" })) },
  };
}

/** The command a sandbox runs: the plan's environment, then the adapter's command for the launch. */
export const launchCommand = (adapter: HarnessAdapter, plan: LaunchPlan, launch: Launch): string => {
  const env = Object.entries(plan.env).map(([name, value]) => `${name}=${quote(value)}`).join(" ");
  return `${env} ${adapter.command(plan.spec, launch)}`;
};
