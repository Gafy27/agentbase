// The whole API, once: every route the local server answers, keyed "METHOD /path", with its request and reply shapes. Every host imports
// this table: the local server (src/api/routes.ts), the Worker (cloud/src/), the desktop (apps/desktop/src/) and the CLI (src/cli/main.ts).
// A host that lacks a route does not compile (Handlers<Ctx>), and a reply is parsed against its shape before it is sent (respond).
// This file imports only zod and the contract's own modules, so it runs anywhere the route layer does.

import { z } from "zod";
import * as ades from "./ades.ts";
import * as agents from "./agents.ts";
import * as connections from "./connections.ts";
import * as devices from "./devices.ts";
import * as machines from "./machines.ts";
import * as providers from "./providers.ts";
import * as sessions from "./sessions.ts";
import * as tools from "./tools.ts";

/** A route's :id, and the one parameter every route has. */
const IdParams = z.object({ id: z.string().min(1) });

/**
 * The wire shape of one route.
 * - `params`, `query`, `body`: the request, each parsed before the handler runs (a bad one is a 400 with its issues).
 * - `status`: the success status (default 200). 204 answers with no body, so `reply` is `z.null()`.
 * - `empty`: a reply of null answers with this status and no body (a device poll with no job).
 * - `stream`: the reply is a server-sent event stream, not JSON; the handler returns the Response itself.
 */
export interface Spec {
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  status?: 200 | 201 | 202 | 204;
  reply: z.ZodType;
  empty?: 204;
  stream?: true;
}

/** The whole API: one entry per route. A host implements every key (Handlers below). */
export const contract = {
  // Machines: a sandbox or a device, addressed by name.
  "GET /machines": { reply: machines.Machines },
  "POST /machines": { body: machines.MachineCreate, status: 201, reply: machines.DeviceMachine },
  "GET /machines/:id": { params: IdParams, reply: machines.Machine },
  "DELETE /machines/:id": { params: IdParams, status: 204, reply: z.null() },
  "POST /machines/:id/pause": { params: IdParams, reply: machines.Machine },
  "POST /machines/:id/resume": { params: IdParams, reply: machines.Machine },
  "POST /machines/:id/check": { params: IdParams, query: sessions.MachineCheckQuery, reply: machines.MachineCheck },
  "GET /machines/:id/sessions": { params: IdParams, reply: sessions.AgentSessions },
  "POST /machines/:id/install-ade": { params: IdParams, body: ades.AdeBody, reply: machines.PairingLink },
  "POST /machines/:id/pair-ade": { params: IdParams, body: ades.AdeBody, reply: machines.PairingLink },

  // Provider keys and sandbox sizes.
  "GET /providers": { reply: providers.ProviderConnections },
  "POST /providers": { body: providers.ProviderAdd, status: 201, reply: providers.ProviderConnection },
  "DELETE /providers/:id": { params: IdParams, query: providers.ProviderQuery, status: 204, reply: z.null() },
  "GET /sandbox-providers": { reply: providers.SandboxProviders },

  // Agents and their logins.
  "GET /agents": { reply: agents.Agents },
  "GET /subscriptions": { reply: agents.Subscriptions },
  "POST /subscriptions": { body: agents.SubscriptionAdd, status: 201, reply: agents.SubscriptionSaved },

  // Connectors, connections, GitHub App sign-ins and the repositories a forge connection sees.
  "GET /connectors": { reply: connections.Connectors },
  "GET /connections": { reply: connections.Connections },
  "POST /connections": { body: connections.ConnectionAdd, status: 201, reply: connections.ConnectionSaved },
  "DELETE /connections/:id": { params: IdParams, status: 204, reply: z.null() },
  "POST /connections/:id/sign-in": { params: IdParams, body: connections.SignInStart, reply: connections.SignInStarted },
  "POST /connections/sign-ins/:id": { params: IdParams, reply: connections.SignInPoll },
  "GET /git/repos": { query: connections.GitReposQuery, reply: connections.GitRepos },

  // Service ADEs (paired from the desktop app) on a machine.
  "GET /ades": { reply: ades.Ades },

  // Tools (Composio toolkits).
  "GET /tools": { reply: tools.ToolRows },
  "GET /tools/catalog": { reply: tools.CatalogToolkits },
  "GET /tools/connected": { reply: tools.ToolRows },
  "POST /tools/:id/enable": { params: IdParams, reply: tools.ToolEnabled },
  "DELETE /tools/:id": { params: IdParams, reply: tools.ToolEnabled },
  "POST /tools/:id/connect": { params: IdParams, reply: tools.ToolLink },

  // Agent sessions: interactive (the CLI runs the command in the sandbox) and headless (turns, streamed events, approvals).
  "POST /agent-session": { body: sessions.InteractiveStart, status: 201, reply: sessions.SessionStart },
  "POST /agent-session/ssh": { body: sessions.SshRequest, status: 201, reply: sessions.SshAttach },
  "POST /agent-session/end": { body: sessions.InteractiveEnd, status: 204, reply: z.null() },
  "POST /agent-sessions": { body: sessions.SessionCreate, status: 201, reply: sessions.SessionCreated },
  "GET /agent-sessions/:id": { params: IdParams, reply: sessions.SessionState },
  "POST /agent-sessions/:id/model": { params: IdParams, body: sessions.SessionModel, status: 204, reply: z.null() },
  "POST /agent-sessions/:id/turns": { params: IdParams, body: sessions.TurnPrompt, status: 202, reply: sessions.TurnStarted },
  "GET /agent-sessions/:id/events": { params: IdParams, query: sessions.EventsQuery, stream: true, reply: z.null() },
  "POST /agent-sessions/:id/approvals": { params: IdParams, body: sessions.SessionApproval, status: 204, reply: z.null() },
  "POST /agent-sessions/:id/cancel": { params: IdParams, status: 204, reply: z.null() },
  "POST /agent-sessions/:id/end": { params: IdParams, status: 204, reply: z.null() },

  // The device side (docs/devices.md): the daemon polls for a job, and posts its result.
  "POST /device/poll": { reply: devices.DeviceJob.nullable(), empty: 204 },
  "POST /device/result": { body: devices.DeviceResult, status: 204, reply: z.null() },
} satisfies Record<string, Spec>;

export type Key = keyof typeof contract;
type SpecOf<K extends Key> = (typeof contract)[K];

/** A route's reply as the handler gives it: its parsed shape, or a Response for a stream. */
export type Reply<K extends Key> = SpecOf<K> extends { stream: true } ? Response : z.output<SpecOf<K>["reply"]>;

/** What a handler is given: the parsed path, query and body, for the routes that have them. */
export type Input<K extends Key> = {
  params: SpecOf<K> extends { params: infer P extends z.ZodType } ? z.output<P> : Record<string, never>;
  query: SpecOf<K> extends { query: infer Q extends z.ZodType } ? z.output<Q> : Record<string, never>;
  body: SpecOf<K> extends { body: infer B extends z.ZodType } ? z.output<B> : undefined;
};

/** Every host implements every key. A route missing here is a compile error, not a 404 found later by a test. */
export type Handlers<Ctx> = {
  [K in Key]: (input: Input<K>, ctx: Ctx) => Promise<Reply<K>>;
};

/**
 * The one way a host answers a route. The value is parsed against the route's reply shape first, so a handler that drifts from the
 * contract fails here, in its own test, and not in a client. Fields the shape does not name are dropped, never sent.
 */
export function respond<K extends Key>(key: K, value: Reply<K>): Response {
  const spec: Spec = contract[key];
  if (spec.stream) return value as Response;
  const status = spec.status ?? 200;
  if (value === null && spec.empty !== undefined) return new Response(null, { status: spec.empty });
  // A reply that does not match its shape is the host's own fault, so it is not thrown as a ZodError: a host maps a ZodError to a 400 for the
  // request. It is a plain error, which the host answers as a 500 and logs.
  const parsed = spec.reply.safeParse(value);
  if (!parsed.success) throw new Error(`the reply to ${key} does not match its contract`);
  const body = parsed.data;
  if (status === 204) return new Response(null, { status });
  return Response.json(body, { status });
}

/**
 * A request's path parameters, query and body, each parsed against the route's spec. A bad one throws the zod error (the host answers it
 * 400). A body that is not JSON parses as nothing, so a required body fails the same way.
 */
export async function requestInput<K extends Key>(key: K, params: Record<string, string>, url: URL, request: Request): Promise<Input<K>> {
  const spec: Spec = contract[key];
  const parsedParams = spec.params ? spec.params.parse(params) : {};
  const query = spec.query ? spec.query.parse(Object.fromEntries(url.searchParams)) : {};
  const body = spec.body ? spec.body.parse(await request.json().catch(() => undefined)) : undefined;
  return { params: parsedParams, query, body } as Input<K>;
}

/**
 * The method, path and body a call to a route sends: the route's path parameters (each encoded, so a name cannot add a segment), its
 * query, and its body, each parsed against the route's spec first (a bad one throws the zod error, before anything is sent).
 */
export function requestOf<K extends Key>(key: K, input: { params?: unknown; query?: unknown; body?: unknown } = {}): { method: string; path: string; body: unknown } {
  const spec: Spec = contract[key];
  const [method, pattern] = key.split(" ") as [string, string];
  const params = (spec.params ? spec.params.parse(input.params ?? {}) : {}) as Record<string, unknown>;
  const path = pattern.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(String(params[name])));
  const query = (spec.query ? spec.query.parse(input.query ?? {}) : {}) as Record<string, unknown>;
  const search = new URLSearchParams(Object.entries(query).map(([name, value]): [string, string] => [name, String(value)])).toString();
  const body = spec.body ? spec.body.parse(input.body) : undefined;
  return { method, path: search ? `${path}?${search}` : path, body };
}

/** The key of a method and path, when one of the routes matches. A `:name` segment takes any value. Null: no such route. */
export function routeKey(method: string, pathname: string): { key: Key; params: Record<string, string> } | "method-not-allowed" | null {
  const parts = pathname.split("/");
  let pathExists = false;
  for (const key of Object.keys(contract) as Key[]) {
    const space = key.indexOf(" ");
    const verb = key.slice(0, space);
    const want = key.slice(space + 1).split("/");
    if (want.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < want.length && matched; i++) {
      const segment = want[i]!;
      if (segment.startsWith(":")) params[segment.slice(1)] = decodeURIComponent(parts[i]!);
      else matched = segment === parts[i];
    }
    if (!matched) continue;
    pathExists = true;
    if (verb === method) return { key, params };
  }
  return pathExists ? "method-not-allowed" : null;
}
