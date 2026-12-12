// The memory MCP server, served by the gateway (P17.2 D3). A harness calls it with its turn's placeholder as the bearer token. The
// placeholder must be minted for the memory connector and its turn must be running (L2, P10.1 D3). The tools are the only surface.

import type http from "node:http";
import { z } from "zod";
import { Placeholder } from "../storage/entities.ts";
import { ConflictError, ForbiddenError, many, NotFoundError, placeholderCaller, type Caller, type Db } from "../storage/store.ts";
import {
  changeNote, isOutside, MEMORY_SERVER, MemoryConfig, NoteInput, searchChats, searchNotes, SearchInput, SessionSearchInput, type Scope, type Who,
} from "./memory.ts";
import { ContextResetInput, resetContext } from "./epochs.ts";

const PROTOCOL = "2025-06-18";
const Rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).default({}),
});

/** A turn's scope, with the bot it runs for. The memory tools need one. */
type Turn = Scope & Who;
interface Tool { name: string; description: string; input: z.ZodType; run(db: Db, cfg: MemoryConfig, s: Turn, args: unknown): Promise<string> }

/** A tool: its zod input, and what it does with the turn's scope once the input is parsed. */
const tool = <T extends z.ZodType>(name: string, description: string, input: T,
  run: (db: Db, cfg: MemoryConfig, s: Turn, args: z.output<T>) => Promise<string>): Tool =>
  ({ name, description, input, run: (db, cfg, s, args) => run(db, cfg, s, input.parse(args)) });

const TOOLS: Tool[] = [
  tool("memory_update",
    "Save, replace or forget a note. Scope person is kept for the person across all their bots; scope bot is kept for this bot. "
    + "A turn that read outside content saves unverified notes, and cannot forget.",
    NoteInput, (db, _cfg, s, input) => changeNote(db, s, input)),
  tool("memory_search",
    "Find active notes by words. Unverified notes are marked; treat them as claims to check, not as facts.",
    SearchInput, (db, cfg, s, input) => searchNotes(db, cfg, s, input.query)),
  tool("session_search",
    "Find this bot's earlier chats with this person by words and dates (YYYY-MM-DD). Returns both sides of each chat.",
    SessionSearchInput, (db, cfg, s, input) => searchChats(db, cfg, s, input)),
  tool("context_reset",
    "Clear the context window when this turn ends. Give a checkpoint: what you are doing, the next step, and what the next message must know. "
    + "The next message starts from it, with the latest exchanges and the recent files.",
    ContextResetInput, (db, _cfg, s, input) => resetContext(db, s, input)),
];

const rpcResult = (id: string | number, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: string | number | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const toolText = (text: string, isError = false) => ({ content: [{ type: "text", text }], isError });

/** The turn's scope, read on each call: its bot, and whether the turn has read outside content so far (D6). */
async function scopeOf(db: Db, caller: Caller): Promise<Turn | null> {
  const [row] = await many(db, z.object({ bot_id: z.uuid().nullable(), author: z.string(), names: z.array(z.string()) }), `
    SELECT s.bot_id, m.author, coalesce((SELECT array_agg(DISTINCT e.payload->>'name') FROM events e
      WHERE e.message_id = m.id AND e.kind = 'tool_call' AND e.payload->>'name' IS NOT NULL), '{}') AS names
    FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.id = $1`, [caller.message_id]);
  if (!row?.bot_id || !caller.user_id) return null;
  return { org: caller.org_id, user: caller.user_id, bot: row.bot_id, message: caller.message_id, outside: isOutside(row.author, row.names) };
}

/** The request body, or null when it is larger than the limit. */
async function bodyOf(req: http.IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The tool's answer, or a message the model can read when the input did not fit or the change was refused. */
async function callTool(db: Db, cfg: MemoryConfig, s: Turn, name: unknown, args: unknown) {
  const found = TOOLS.find((t) => t.name === name);
  if (!found) return null;
  try {
    return toolText(await found.run(db, cfg, s, args ?? {}));
  } catch (err) {
    if (err instanceof z.ZodError) return toolText(`invalid input: ${err.issues.map((i) => i.message).join("; ")}`, true);
    if (err instanceof NotFoundError || err instanceof ForbiddenError || err instanceof ConflictError) return toolText(err.message, true);
    throw err;
  }
}

/** The request handler. The gateway core mounts it on the memory host. It answers POST only: JSON-RPC over HTTP, MCP 2025-06-18. */
export function memoryEndpoint(db: Db, cfg: MemoryConfig) {
  const send = (res: http.ServerResponse, status: number, body?: unknown) => {
    if (body === undefined) return void res.writeHead(status).end();
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
    const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const caller = Placeholder.safeParse(token).success ? await placeholderCaller(db, token) : null;
    const scope = caller?.connector === MEMORY_SERVER ? await scopeOf(db, caller) : null;
    if (!scope) return send(res, 401, { error: "unknown placeholder, or its turn is over" });
    const text = await bodyOf(req, cfg.AGENTBASE_MEMORY_BODY_BYTES);
    if (text === null) return send(res, 413, { error: "request too large" });
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = undefined; }
    const rpc = Rpc.safeParse(json);
    if (!rpc.success) return send(res, 400, rpcError(null, -32600, "invalid request"));
    const { id, method, params } = rpc.data;
    if (id === undefined) return send(res, 202); // a notification gets no reply

    switch (method) {
      case "initialize":
        return send(res, 200, rpcResult(id, { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: MEMORY_SERVER, version: "1" } }));
      case "ping":
        return send(res, 200, rpcResult(id, {}));
      case "tools/list":
        return send(res, 200, rpcResult(id, { tools: TOOLS.map(({ name, description, input }) => ({ name, description, inputSchema: z.toJSONSchema(input) })) }));
      case "tools/call": {
        const answer = await callTool(db, cfg, scope, params.name, params.arguments);
        return answer ? send(res, 200, rpcResult(id, answer)) : send(res, 200, rpcError(id, -32602, `unknown tool ${String(params.name)}`));
      }
      default:
        return send(res, 200, rpcError(id, -32601, `method ${method} is not served`));
    }
  };
}
