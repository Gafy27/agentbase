// The tools a box gets from Composio: one session per box (per machine), its one MCP entry, and the enabled tools the person has not
// connected, which the box starts without. A launch asks for this before the box starts: a tool the person has not connected is left out of the box, and
// the launch says so.

import type { Config } from "../config.ts";
import type { MachineRow } from "../storage/entities.ts";
import { ConflictError, enabledToolIds, ensureToolIdentity, machineToolSession, setMachineToolSession, type Db } from "../storage/store.ts";
import type { McpEndpoint, ToolRouter, ToolSession } from "./port.ts";
import { ToolSlug } from "./slug.ts";

export type ComposioSettings = Config["composio"];

/** The one MCP server entry a box's agent is given: its name, the session's MCP URL, and the headers that carry its credential. */
export interface McpServerEntry { name: string; url: string; headers: Record<string, string> }

/** Composio issued no usable MCP credential. The message names both origins, never a key. */
export class ComposioHeadersError extends Error {}

/** The enabled tools' toolkit slugs, sorted and without repeats. A slug that is not well formed is refused, not sent. */
export function toolkitsOf(tools: readonly string[]): string[] {
  return [...new Set(tools.map((tool) => ToolSlug.parse(tool)))].sort();
}

const origin = (url: string) => new URL(url).origin;

/** The MCP endpoint of a session, asserted: it must exist and carry headers. Without them the box would reach Composio unauthenticated. */
function endpointOf(session: ToolSession, settings: ComposioSettings): McpEndpoint {
  const api = origin(settings.baseUrl);
  if (session.mcp === null) {
    throw new ComposioHeadersError(`Composio returned a session with no MCP endpoint; the Composio API is at ${api}`);
  }
  if (Object.keys(session.mcp.headers).length === 0) {
    throw new ComposioHeadersError(
      `Composio returned an MCP endpoint at ${origin(session.mcp.url)} with no credential headers; the Composio API is at ${api}. ` +
        "The credential is issued only when the two origins match (composio.baseUrl), so the box was not started.",
    );
  }
  return session.mcp;
}

export interface BoxToolsInput {
  db: Db;
  /** The tool router, or null when this control plane has no Composio key. */
  router: ToolRouter | null;
  settings: ComposioSettings;
  user: string;
  machine: MachineRow;
  /** Whether the agent a launch runs takes MCP servers at all. */
  agentTakesTools: boolean;
  /** The agent's name, for the message when it takes none. */
  agentLabel: string;
  now?: Date;
}

/** The result of deciding a box's tools: the MCP entry for the connected ones (null when none is connected), and the enabled tools not connected yet. */
export interface BoxTools {
  entry: McpServerEntry | null;
  /** The toolkits the person enabled and has connected: the ones the entry gives. Sorted. */
  toolkits: string[];
  /** The toolkits the person enabled and has not connected. The box starts without them. */
  unconnected: string[];
  /** The toolkits the person enabled, but the agent takes no tools from agentbase: the box starts without them. Sorted. */
  withheld: string[];
  /** The notice for the withheld tools, naming the agent, or null when none are withheld. */
  withheldNotice: string | null;
}

/** The notice a launch shows for tools it started without, so the person knows which to connect in the Tools tab. */
export const unconnectedNotice = (unconnected: readonly string[]): string =>
  `${unconnected.join(", ")}: not connected, so this session starts without ${unconnected.length === 1 ? "it" : "them"}; connect in the Tools tab`;

/** The notice for enabled tools an agent takes none of: the session starts without them, and the person can turn them off for this agent. */
export const withheldNotice = (agentLabel: string, withheld: readonly string[]): string =>
  `${withheld.join(", ")}: ${agentLabel} takes no tools from agentbase yet, so this session starts without ${withheld.length === 1 ? "it" : "them"}`;

/** The box's MCP entry for the person's enabled tools that are connected, or null. See boxToolsReport. */
export async function boxTools(i: BoxToolsInput): Promise<McpServerEntry | null> {
  return (await boxToolsReport(i)).entry;
}

/**
 * The box's MCP entry for the enabled tools the person has connected, and the names of the enabled ones they have not. A missing
 * connection no longer stops the launch: the box gets the connected tools only, and the launch reports the rest. An agent that takes no
 * tools from agentbase starts without the enabled ones, and the launch says so. The session is kept per box and recreated when its set
 * of connected toolkits changes. Nothing here starts a box.
 */
export async function boxToolsReport(i: BoxToolsInput): Promise<BoxTools> {
  const { db, settings, user, machine } = i;
  const composioUser = ensureToolIdentity(db, user);
  const enabled = toolkitsOf(enabledToolIds(db, user));
  const none = { entry: null, toolkits: [], unconnected: [], withheld: [], withheldNotice: null };
  if (enabled.length === 0) return none;
  if (!i.agentTakesTools) {
    return { ...none, withheld: enabled, withheldNotice: withheldNotice(i.agentLabel, enabled) };
  }
  const router = i.router;
  if (!router) throw new ConflictError("the enabled tools run on Composio, which this control plane has no key for: set COMPOSIO_API_KEY");

  const connected = new Set(await router.connectedToolkits(composioUser));
  const toolkits = enabled.filter((toolkit) => connected.has(toolkit));
  const unconnected = enabled.filter((toolkit) => !connected.has(toolkit));
  if (toolkits.length === 0) return { ...none, toolkits, unconnected };

  const now = i.now ?? new Date();
  const stored = machineToolSession(db, user, machine.id);
  const usable = stored !== null
    && JSON.stringify(stored.toolkits) === JSON.stringify(toolkits)
    && Date.parse(stored.expires_at) - settings.renewMarginSeconds * 1000 > now.getTime();

  let session: ToolSession | null = null;
  if (usable && stored) {
    // A session Composio no longer has (or one that came back without MCP) is replaced below.
    session = await router.resume(stored.session_id).catch(() => null);
    if (session?.mcp == null) session = null;
  }
  if (session === null) {
    session = await router.create(composioUser, { toolkits, mcp: true, directTools: settings.sessionPreset === "direct_tools" });
    const endpoint = endpointOf(session, settings);
    setMachineToolSession(db, user, machine.id, {
      session_id: session.id,
      mcp_url: endpoint.url,
      expires_at: new Date(now.getTime() + settings.sessionLifetimeSeconds * 1000).toISOString(),
      toolkits,
    });
  }
  const endpoint = endpointOf(session, settings);
  return { entry: { name: settings.serverName, url: endpoint.url, headers: endpoint.headers }, toolkits, unconnected, withheld: [], withheldNotice: null };
}
