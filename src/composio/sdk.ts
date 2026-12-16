// The Composio SDK behind the ToolRouter port. The key is passed in explicitly: left unset, the SDK would read COMPOSIO_API_KEY and a CLI key
// file of its own, and this file never lets it fall back to either. Nothing here logs a key, a header or a request.

import { Composio } from "@composio/core";
import type { McpEndpoint, ToolRouter, ToolSession } from "./port.ts";

/** The part of an SDK session this control plane uses. The SDK's own type is wider. */
interface SdkSession {
  readonly sessionId: string;
  readonly mcp?: { url: string; headers?: Record<string, string> };
  toolkits(options: { toolkits: string[] }): Promise<{ items: { slug: string; isNoAuth: boolean; connection?: { isActive: boolean } }[] }>;
  authorize(toolkit: string): Promise<{ redirectUrl?: string | null }>;
}

const wrap = (session: SdkSession): ToolSession => ({
  id: session.sessionId,
  mcp: session.mcp ? ({ url: session.mcp.url, headers: { ...(session.mcp.headers ?? {}) } } satisfies McpEndpoint) : null,
  async connections(toolkits) {
    const page = await session.toolkits({ toolkits: [...toolkits] });
    return Object.fromEntries(toolkits.map((slug) => [
      slug,
      page.items.some((item) => item.slug === slug && (item.isNoAuth || item.connection?.isActive === true)),
    ]));
  },
  async connectLink(toolkit) {
    const request = await session.authorize(toolkit);
    if (!request.redirectUrl) throw new Error(`Composio gave no connect link for ${toolkit}`);
    return request.redirectUrl;
  },
});

/** The tool router over the Composio SDK, at the API base URL the config names. */
export function sdkRouter({ apiKey, baseUrl }: { apiKey: string; baseUrl: string }): ToolRouter {
  const client = new Composio({ apiKey, baseURL: baseUrl });
  return {
    async toolkitExists(slug) {
      try {
        await client.toolkits.get(slug);
        return true;
      } catch (err) {
        if (err instanceof Error && "statusCode" in err && err.statusCode === 404) return false;
        throw err;
      }
    },
    async create(userId, { toolkits, mcp, directTools }) {
      // sandbox.enable is off: a box runs its own commands, so Composio's code sandbox would only be a second place for them to run.
      const config = {
        toolkits: [...toolkits],
        sandbox: { enable: false },
        ...(mcp ? { mcp: true } : {}),
        ...(directTools ? { sessionPreset: "direct_tools" as const } : {}),
      };
      return wrap((await client.sessions.create(userId, config as never)) as unknown as SdkSession);
    },
    async resume(sessionId) {
      return wrap((await client.sessions.use(sessionId, { mcp: true } as never)) as unknown as SdkSession);
    },
  };
}
