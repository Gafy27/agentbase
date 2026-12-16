// The tools a box gets from Composio: one session per box (per machine), its one MCP entry, and the connect links for any enabled tool the
// person has not connected. A launch asks for this before the box starts: a missing connection returns its link and the box is not started,
// so a box never starts whose tools would fail.

import type { Config } from "../config.ts";
import type { MachineRow } from "../storage/entities.ts";
import { ConflictError, enabledToolIds, ensureToolIdentity, machineToolSession, setMachineToolSession, type Db } from "../storage/store.ts";
import type { McpEndpoint, ToolRouter, ToolSession } from "./port.ts";

export type ComposioSettings = Config["composio"];

/** The one MCP server entry a box's agent is given: its name, the session's MCP URL, and the headers that carry its credential. */
export interface McpServerEntry { name: string; url: string; headers: Record<string, string> }

/** A tool the person has enabled but not connected: its id, its toolkit, and the link to connect it. */
export interface ConnectLink { tool: string; toolkit: string; url: string }

/** A launch that cannot run its tools until the person connects them. It is a conflict, and it names the links. */
export class ConnectRequired extends ConflictError {
  readonly links: ConnectLink[];
  constructor(links: ConnectLink[]) {
    super(`connect ${links.map((l) => l.tool).join(", ")} first: ${links.map((l) => `${l.tool} ${l.url}`).join("; ")}`);
    this.links = links;
  }
}

/** Composio issued no usable MCP credential. The message names both origins, never a key. */
export class ComposioHeadersError extends Error {}

/** The enabled tools' toolkit slugs, sorted and without repeats. A tool the config no longer names is refused, not dropped. */
export function toolkitsOf(settings: ComposioSettings, tools: readonly string[]): string[] {
  const unknown = tools.filter((tool) => !(tool in settings.tools));
  if (unknown.length > 0) {
    throw new ConflictError(`${unknown.join(", ")} ${unknown.length === 1 ? "is" : "are"} no longer configured: disable ${unknown.length === 1 ? "it" : "them"}`);
  }
  return [...new Set(tools.map((tool) => settings.tools[tool]!))].sort();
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

/**
 * The box's MCP entry for the person's enabled tools, or null when none are enabled. A session that is still usable (its toolkits are the
 * same, and it has not reached its renewal margin) is resumed; any other is created and stored on the machine. A missing connection throws
 * ConnectRequired with the link for each tool. Nothing here starts a box.
 */
export async function boxTools(i: BoxToolsInput): Promise<McpServerEntry | null> {
  const { db, settings, user, machine } = i;
  const composioUser = ensureToolIdentity(db, user, settings.defaultTools);
  const toolkits = toolkitsOf(settings, enabledToolIds(db, user));
  if (toolkits.length === 0) return null;
  if (!i.agentTakesTools) {
    throw new ConflictError(`${i.agentLabel} takes no tools from agentbase yet: disable the tools or choose another agent`);
  }
  if (!i.router) throw new ConflictError("the enabled tools run on Composio, which this control plane has no key for: set COMPOSIO_API_KEY");

  const now = i.now ?? new Date();
  const stored = machineToolSession(db, user, machine.id);
  const usable = stored !== null
    && JSON.stringify(stored.toolkits) === JSON.stringify(toolkits)
    && Date.parse(stored.expires_at) - settings.renewMarginSeconds * 1000 > now.getTime();

  let session: ToolSession | null = null;
  if (usable && stored) {
    // A session Composio no longer has (or one that came back without MCP) is replaced below.
    session = await i.router.resume(stored.session_id).catch(() => null);
    if (session?.mcp == null) session = null;
  }
  if (session === null) {
    session = await i.router.create(composioUser, { toolkits, mcp: true, directTools: settings.sessionPreset === "direct_tools" });
    const endpoint = endpointOf(session, settings);
    setMachineToolSession(db, user, machine.id, {
      session_id: session.id,
      mcp_url: endpoint.url,
      expires_at: new Date(now.getTime() + settings.sessionLifetimeSeconds * 1000).toISOString(),
      toolkits,
    });
  }
  const endpoint = endpointOf(session, settings);

  const connected = await session.connections(toolkits);
  const missing = toolkits.filter((toolkit) => connected[toolkit] !== true);
  if (missing.length > 0) {
    const links = await Promise.all(missing.map(async (toolkit): Promise<ConnectLink> => ({
      tool: enabledToolIds(db, user).find((tool) => settings.tools[tool] === toolkit) ?? toolkit,
      toolkit,
      url: await session!.connectLink(toolkit),
    })));
    throw new ConnectRequired(links);
  }
  return { name: settings.serverName, url: endpoint.url, headers: endpoint.headers };
}
