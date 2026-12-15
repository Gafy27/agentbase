// The CLI's one HTTP path. Replies are parsed with zod. A refused request becomes an ApiError that keeps the status and the
// body, so a caller can read what the server said.

import { z } from "zod";
import { CliError, settings } from "./config.ts";

/** A refused request says why: its message and the field issues zod found. */
const Problem = z.object({
  error: z.string().default("request failed"),
  issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() })).default([]),
});

function describe(status: number, body: unknown): string {
  const problem = Problem.safeParse(body);
  if (!problem.success) return `request failed (HTTP ${status})`;
  const { error, issues } = problem.data;
  return [error, ...issues.map((i) => `  ${i.path.join(".")}: ${i.message}`)].join("\n");
}

export class ApiError extends CliError {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown) {
    super(status === 401 ? "not authorized: the server holds a different token than this config.json; check that both use the same AGENTBASE_HOME, then restart agentbase serve" : describe(status, body));
    this.status = status;
    this.body = body;
  }
}

/** A request whose JSON reply is parsed with `schema`. A refused request throws an ApiError. */
export async function api<T extends z.ZodType>(method: string, path: string, schema: T, call: { body?: unknown } = {}): Promise<z.output<T>> {
  const { url, token } = settings();
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (call.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(url + path, { method, headers, body: call.body === undefined ? undefined : JSON.stringify(call.body) }).catch(() => {
    throw new CliError(`cannot reach the agentbase server at ${url}: start it with agentbase serve`);
  });
  const payload: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, payload);
  return schema.parse(payload);
}
