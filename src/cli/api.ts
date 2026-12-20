// The CLI's one HTTP path. Replies are parsed with zod. A refused request becomes an ApiError that keeps the status and the
// body, so a caller can read what the server said.

import { z } from "zod";
import { contract, requestOf, type Key } from "../contract/routes.ts";
import { CliError } from "./config.ts";
import { settings } from "./servers.ts";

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

/** A 401 names the fix for the server it came from: a local token that differs, or a sign-in that has ended. */
function unauthorized(local: boolean): string {
  return local
    ? "not authorized: the server holds a different token than this config.json; check that both use the same AGENTBASE_HOME, then restart agentbase serve"
    : "not authorized: the token was refused or has ended: agentbase login --server NAME, or check AGENTBASE_TOKEN";
}

export class ApiError extends CliError {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, local = true) {
    super(status === 401 ? unauthorized(local) : describe(status, body));
    this.status = status;
    this.body = body;
  }
}

/** A request whose JSON reply is parsed with `schema`. A refused request throws an ApiError. */
export async function api<T extends z.ZodType>(method: string, path: string, schema: T, call: { body?: unknown } = {}): Promise<z.output<T>> {
  const { url, token, local } = await settings();
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (call.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(url + path, { method, headers, body: call.body === undefined ? undefined : JSON.stringify(call.body) }).catch(() => {
    throw new CliError(local ? `cannot reach the agentbase server at ${url}: start it with agentbase serve` : `cannot reach ${url}: check the address with agentbase server list`);
  });
  const payload: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, payload, local);
  return schema.parse(payload);
}

/** A route's reply as the CLI reads it: the contract's reply shape, parsed from the server's answer. */
export type RouteReply<K extends Key> = z.output<(typeof contract)[K]["reply"]>;

/**
 * A call to a route the contract names (src/contract/routes.ts): its path, query and body are the contract's, and its reply is parsed
 * with the contract's shape. A route the server does not serve for this host answers 404 NOT_AVAILABLE, which is an ApiError here.
 */
export function route<K extends Key>(key: K, input: { params?: unknown; query?: unknown; body?: unknown } = {}): Promise<RouteReply<K>> {
  const { method, path, body } = requestOf(key, input);
  return api(method, path, contract[key].reply, { body }) as Promise<RouteReply<K>>;
}
