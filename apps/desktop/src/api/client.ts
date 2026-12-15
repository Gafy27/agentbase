// The API client. It does not know how a request is sent: the app passes a transport (the shell's proxy, in Tauri), and tests pass a
// fetch-based one. Each reply is parsed with the schema the caller gives, so a reply the app does not expect is an error, not a value.

import { z } from "zod";
import type { ApiReply } from "../schemas.ts";

export type Method = "GET" | "POST" | "DELETE";
export type Transport = (method: Method, path: string, body?: unknown) => Promise<ApiReply>;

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
  call<T extends z.ZodType>(method: Method, path: string, schema: T, body?: unknown): Promise<z.output<T>>;
}

/** A path segment, encoded, so a name with a space or a slash cannot change the route. */
export const seg = (value: string): string => encodeURIComponent(value);

export function createApi(transport: Transport): Api {
  return {
    async call(method, path, schema, body) {
      const reply = await transport(method, path, body);
      if (reply.status < 200 || reply.status >= 300) throw new ApiError(reply.status, reply.body);
      return schema.parse(reply.body);
    },
  };
}
