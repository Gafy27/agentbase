// The API client. It does not know how a request is sent: the app passes a transport (the shell's proxy, in Tauri), and tests pass a
// fetch-based one. A call names its route in the contract ("GET /machines/:id"), so its path, query and body are the contract's, and its
// reply is parsed with the contract's reply shape: a reply the contract does not name is an error, not a value.

import { z } from "zod";
import { contract, requestOf, type Key } from "../../../../src/contract/routes.ts";
import type { ApiReply } from "../schemas.ts";

export type Method = "GET" | "POST" | "DELETE";
export type Transport = (method: Method, path: string, body?: unknown) => Promise<ApiReply>;

type SpecOf<K extends Key> = (typeof contract)[K];

/** What a call gives a route: its path parameters, query and body, each as the contract's input shape. */
export type CallInput<K extends Key> = (SpecOf<K> extends { params: infer P extends z.ZodType } ? { params: z.input<P> } : {}) &
  (SpecOf<K> extends { query: infer Q extends z.ZodType } ? { query: z.input<Q> } : {}) &
  (SpecOf<K> extends { body: infer B extends z.ZodType } ? { body: z.input<B> } : {});

/** A route's reply as the client gives it: its parsed shape, or null when the route answers 204. */
export type CallReply<K extends Key> = SpecOf<K> extends { stream: true } ? never : z.output<SpecOf<K>["reply"]>;

/** A reply the server refused. Its message is what the server said, with the field issues it listed. */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, body: unknown) {
    super(describe(status, body));
    this.status = status;
  }
}

const Problem = z.object({
  error: z.string().default("request failed"),
  issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() })).default([]),
});

function describe(status: number, body: unknown): string {
  if (status === 401) return "not authorized: the server holds a different token than this config.json; check that both use the same AGENTBASE_HOME, then restart agentbase serve";
  const problem = Problem.safeParse(body);
  if (!problem.success) return `request failed (HTTP ${status})`;
  return [problem.data.error, ...problem.data.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`)].join("\n");
}

export interface Api {
  call<K extends Key>(key: K, ...input: {} extends CallInput<K> ? [input?: CallInput<K>] : [input: CallInput<K>]): Promise<CallReply<K>>;
}

export function createApi(transport: Transport): Api {
  return {
    async call(key, ...rest) {
      const { method, path, body } = requestOf(key, rest[0] ?? {});
      const reply = await transport(method as Method, path, body);
      if (reply.status < 200 || reply.status >= 300) throw new ApiError(reply.status, reply.body);
      if (reply.status === 204) return null as CallReply<typeof key>;
      return contract[key].reply.parse(reply.body) as CallReply<typeof key>;
    },
  };
}
