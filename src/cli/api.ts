// The CLI's one HTTP path (P4.1 D1). Replies are parsed with zod. A refused request becomes an ApiError that keeps the
// status and the body, so a caller can read what the server said.

import { z } from "zod";
import { PROVIDERS } from "../agent-spec/schema.ts";
import { MachineState, Message, Role, Session } from "../storage/entities.ts";
import { CliError, settings } from "./config.ts";

export const SessionRef = Session.pick({ id: true, status: true, model: true });
/** What the server returns after a subscription is connected. The token itself is never returned. */
export const Subscription = z.object({ provider: z.string(), expires_at: z.string() });
export const MessageRef = Message.pick({ id: true });
/** What an add, an org list and a key create return (P9.1). A new key is shown here once. */
export const MemberAdded = z.object({ email: z.string(), status: z.enum(["added", "pending"]) });
export const OrgRef = z.object({ org_id: z.uuid(), name: z.string(), role: Role });
export const KeyCreated = z.object({ id: z.uuid(), key: z.string(), expires_at: z.string() });
export const Me = z.object({ org: z.uuid(), user: z.uuid().nullable(), role: Role.nullable(), via: z.enum(["token", "key"]) });

/** A named sandbox record (P1.3 D7). `state` is null until a session first starts its machine. */
export const Sandbox = z.object({
  id: z.string(),
  provider: z.enum(PROVIDERS),
  cpu: z.number().nullable(),
  memory_gib: z.number().nullable(),
  state: MachineState.nullable(),
  active_sessions: z.number().int(),
});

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
    super(status === 401 ? "not signed in: run login, or set AGENTBASE_API_KEY" : describe(status, body));
    this.status = status;
    this.body = body;
  }
}

export interface Call {
  body?: unknown;
  /** Overrides the configured credential (logout revokes the CLI token itself). */
  token?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** One request, unparsed. The caller decides what the reply means, since the event stream is read as it arrives. */
export function send(method: string, path: string, call: Call = {}): Promise<Response> {
  const { url, token } = settings();
  const headers: Record<string, string> = { ...call.headers };
  const bearer = call.token ?? token;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (call.body !== undefined) headers["content-type"] = "application/json";
  return fetch(url.replace(/\/+$/, "") + path, {
    method,
    headers,
    signal: call.signal,
    body: call.body === undefined ? undefined : JSON.stringify(call.body),
  });
}

/** A request whose JSON reply is parsed with `schema`. A refused request throws an ApiError. */
export async function api<T extends z.ZodType>(method: string, path: string, schema: T, call: Call = {}): Promise<z.output<T>> {
  const res = await send(method, path, call);
  const payload: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, payload);
  return schema.parse(payload);
}

/** Server-Sent Events: a block ends at a blank line. Comment lines (the server's keepalives) carry no data and are skipped. */
export async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = block.split("\n").find((line) => line.startsWith("data: "));
      if (data) yield data.slice("data: ".length);
    }
  }
}
