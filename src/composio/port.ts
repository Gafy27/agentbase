// The Composio tool router as the control plane uses it. The SDK sits behind these interfaces (sdk.ts), so the box logic and its tests run
// without a network. Nothing here is a credential a sandbox may hold, except the MCP headers of a session, which go into one box's config.

/** A session's MCP endpoint: its URL, and the headers that carry the session's credential. */
export interface McpEndpoint {
  url: string;
  headers: Record<string, string>;
}

/** One Composio session. `mcp` is null for a session made without MCP. */
export interface ToolSession {
  readonly id: string;
  readonly mcp: McpEndpoint | null;
  /** For each toolkit, whether the user has an active connection to it (or it needs none). */
  connections(toolkits: readonly string[]): Promise<Record<string, boolean>>;
  /** The link the person opens to connect a toolkit. */
  connectLink(toolkit: string): Promise<string>;
}

/** A toolkit in Composio's catalog, as the desktop app lists it: its slug, its name, and its logo and description when Composio has them. */
export interface CatalogToolkit {
  slug: string;
  name: string;
  logo: string | null;
  description: string | null;
}

export interface ToolRouter {
  /** Whether Composio has a toolkit by this slug. An unknown slug is false; any other failure throws. */
  toolkitExists(slug: string): Promise<boolean>;
  /** Composio's toolkit catalog, most used first, as Composio orders it. Composio pages it; this is the first page it returns. */
  catalog(): Promise<CatalogToolkit[]>;
  /** The slugs of the toolkits this Composio user has an active connection to. */
  connectedToolkits(userId: string): Promise<string[]>;
  /** A new session for a Composio user with these toolkits. `mcp` asks for the MCP endpoint; `directTools` exposes each tool itself. */
  create(userId: string, options: { toolkits: readonly string[]; mcp: boolean; directTools: boolean }): Promise<ToolSession>;
  /** An existing session by id. Its MCP endpoint comes back with its current headers. */
  resume(sessionId: string): Promise<ToolSession>;
}
