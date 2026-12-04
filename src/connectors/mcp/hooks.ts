// The MCP connector's hooks (P15.1 D1, D8). A connection's input is checked here before anything is sealed: its name, its https
// address with no user name or password, and one header that the gateway does not own, with a value on one line. The connection covers
// every turn it is wired into; the sandbox holds no credential, only the gateway address and a placeholder (L1).

import { z } from "zod";
import type { Env, Hooks } from "../../gateway/definition.ts";
import { UserUrl } from "../../gateway/ssrf.ts";

/** P15.1 D1: the headers the gateway sets or forbids itself. A connection may not name one. */
const RESERVED = ["host", "content-length", "transfer-encoding", "connection", "cookie"];
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const NAME = /^[a-z][a-z0-9-]{0,62}$/;

const HeaderName = z.string().regex(TOKEN, "must be an HTTP header name")
  .transform((name) => name.toLowerCase())
  .refine((name) => !RESERVED.includes(name), "is a header the gateway sets itself");
const HeaderValue = z.string().min(1).max(4096).refine((value) => !/[\r\n]/.test(value), "must be on one line");

/** The fields a person gives to add an MCP server (P15.1 D8). The name is the connection's label; the value is sealed and never listed. */
export const McpInput = z.strictObject({
  name: z.string().regex(NAME, "must be 1 to 63 lowercase letters, digits or dashes, starting with a letter"),
  url: UserUrl,
  header: HeaderName,
  value: HeaderValue,
});

/** An MCP server takes no options: an agent file lists it as `mcp: {}`. */
export const McpOptions = z.strictObject({});

export function mcpHooks(_env: Env): Hooks {
  return {
    options: (raw) => McpOptions.parse(raw),
    store(input) {
      const parsed = McpInput.parse(input);
      return {
        account: parsed.name,
        stored: { url: parsed.url, header: { name: parsed.header, value: parsed.value } },
        details: { host: new URL(parsed.url).host },
      };
    },
    /** A server the person or an admin added covers every turn it is wired into: it takes no options (P15.1 D1, G1). */
    covers: () => ({ scope: {} }),
    /** The harness reaches the server at the gateway, under the connection's own path, with the placeholder as its bearer token (P15.1 D2, D6). */
    servers: ({ address, placeholder, connection }) => [{
      name: `${connection.account}-${connection.id.slice(0, 8)}`,
      url: `${address.replace(/\/$/, "")}/mcp/${connection.id}`,
      headers: { Authorization: `Bearer ${placeholder}` },
    }],
  };
}
