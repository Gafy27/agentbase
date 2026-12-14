// Newline-delimited JSON-RPC 2.0 on a pair of streams (ACP stdio). A request gets exactly one reply; a notification gets none. The adapter
// also sends requests of its own (`request`, P21.4): the client's reply to each comes back as a response with the same id. Nothing else is
// written to the output.

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { Protocol } from "../../config.ts";
import { messageOf, RpcFailure } from "./protocol.ts";

export type Handler = (params: unknown) => unknown;

const Id = z.union([z.string(), z.number()]);
/** A request or notification from the client (it has a method), or the client's response to one of ours (a result or an error). */
const Envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: Id.optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
type RpcError = { code: number; message: string };

/** The failure of a request to a client that has gone. The caller treats it as the client's no (src/acp/core/adapter.ts). */
const GONE = "the client closed the connection";

export function createRpc(io: { input: Readable; output: Writable; log: (line: string) => void }) {
  const write = (message: object) => io.output.write(JSON.stringify(message) + "\n");
  const fail = (id: string | number | null, error: RpcError) => write({ jsonrpc: "2.0", id, error });
  /** Our requests still waiting for the client's reply, by id. */
  const waiting = new Map<string | number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  let nextId = 0;
  let gone = false;

  const toError = (err: unknown): RpcError => {
    if (err instanceof RpcFailure) return { code: err.code, message: err.message };
    if (err instanceof z.ZodError) return { code: Protocol.rpc.invalidParams, message: z.prettifyError(err) };
    return { code: Protocol.rpc.internal, message: messageOf(err) };
  };

  const dispatch = async (handlers: ReadonlyMap<string, Handler>, { method, id, params }: { method: string; id?: string | number; params?: unknown }) => {
    const handler = handlers.get(method);
    if (!handler) {
      if (id !== undefined) fail(id, { code: Protocol.rpc.methodNotFound, message: `method not found: ${method}` });
      return;
    }
    try {
      const result = await handler(params);
      if (id !== undefined) write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (err) {
      const error = toError(err);
      io.log(`${method}: ${error.message}`);
      if (id !== undefined) fail(id, error);
    }
  };

  /** The client's reply to one of our requests. A reply to nothing we sent is dropped. */
  const settle = (id: string | number, reply: { result?: unknown; error?: { message: string } }) => {
    const call = waiting.get(id);
    if (!call) return;
    waiting.delete(id);
    if (reply.error) call.reject(new Error(reply.error.message));
    else call.resolve(reply.result);
  };

  return {
    notify: (method: string, params: unknown) => write({ jsonrpc: "2.0", method, params }),
    /** Sends a request to the client and resolves with its result. Rejects on the client's error, or at once when the client has gone. */
    request: (method: string, params: unknown): Promise<unknown> =>
      new Promise((resolve, reject) => {
        if (gone) return reject(new Error(GONE));
        const id = ++nextId;
        waiting.set(id, { resolve, reject });
        write({ jsonrpc: "2.0", id, method, params });
      }),
    /** Serves requests until the input closes. Requests still waiting for the client are rejected then. */
    listen: (handlers: ReadonlyMap<string, Handler>) =>
      new Promise<void>((done) => {
        createInterface({ input: io.input })
          .on("line", (line) => {
            let json: unknown;
            try {
              json = JSON.parse(line);
            } catch {
              return fail(null, { code: Protocol.rpc.parse, message: "parse error: the line is not JSON" });
            }
            const env = Envelope.safeParse(json);
            if (!env.success) return fail(null, { code: Protocol.rpc.invalidRequest, message: z.prettifyError(env.error) });
            const { method, id } = env.data;
            if (method === undefined) {
              return id === undefined
                ? fail(null, { code: Protocol.rpc.invalidRequest, message: "a message has a method, or it is a response with an id" })
                : settle(id, env.data);
            }
            void dispatch(handlers, { method, id, params: env.data.params });
          })
          .on("close", () => {
            gone = true;
            for (const call of waiting.values()) call.reject(new Error(GONE));
            waiting.clear();
            done();
          });
      }),
  };
}
