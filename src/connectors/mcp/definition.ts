// An MCP server as a connector definition (P15.1 D1-D5, D8). A person or org adds an https address and one sealed header; every session of
// that person or org gets the server through the gateway. The gateway serves one host for all of them, and the path names the connection.

import { z } from "zod";
import { defineConnector } from "../../gateway/definition.ts";
import { mcpHooks, McpInput, McpOptions } from "./hooks.ts";

export default defineConnector({
  name: "mcp",
  kind: "user-host",
  addressing: "host-and-connection",
  /** The one gateway address every MCP connection shares (P15.1 D2). Deploys set it; the sandbox reaches it. */
  host: "AGENTBASE_MCP_URL",
  upstreams: {},
  routes: [
    { methods: ["GET", "POST", "DELETE"], path: "/mcp/:connection", operation: "mcp" },
    { methods: ["GET", "POST", "DELETE"], path: "/mcp/:connection/*rest", operation: "mcp" },
  ],
  credential: "sealed",
  /** The client presents the placeholder as a bearer token. The gateway sets the sealed header itself (P15.1 D5). */
  presentedIn: ["authorization"],
  refusal: { body: { error: "{message}" }, types: {} },
  messages: {
    missing: "the MCP connection is missing or broken",
    unreachable: "the MCP server could not be reached",
    refused: "the MCP server refused the connection's token: run agentbase connect mcp again",
  },
  stripResponse: ["www-authenticate", "proxy-authenticate", "set-cookie"],
  env: {
    AGENTBASE_MCP_URL: { schema: z.url().optional(), roles: ["api", "worker", "proxy"] },
  },
  connect: "upstream",
  input: McpInput,
  fields: [
    { name: "name", label: "name for this server (lowercase letters, digits, dashes)" },
    { name: "url", label: "https address of the server" },
    { name: "header", label: "header the server reads, for example X-Api-Key" },
    { name: "value", label: "value of that header", secret: true },
  ],
  options: McpOptions,
  defaults: {},
  unit: "server",
  /** Every server the person can use is wired into the turn, each with its own placeholder (P15.1 G1). */
  perTurn: "all",
  hooks: mcpHooks,
});
