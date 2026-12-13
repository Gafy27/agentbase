// The shape of a connector definition (P15.2 D2, D3, D5, D6, D7, D9, D10). A definition is reviewed code: its data is parsed by
// ConnectorDefinition, and its hooks are the few functions data cannot express. Nothing else parses one.

import { z } from "zod";
import type { Caller } from "../storage/entities.ts";
import { UserUrl } from "./ssrf.ts";

export const Role = z.enum(["api", "worker", "proxy"]);
export type Role = z.infer<typeof Role>;

export type Verdict = "ok" | "more" | "refuse";
export type Auth = "bearer" | { basic: string } | { header: string };
export type Env = Record<string, unknown>;

const fn = <T extends (...args: never[]) => unknown>() => z.custom<T>((v) => typeof v === "function");

/** A route's check (D3, D5): reads the start of the body up to `limit` bytes, and says whether the request may go on. */
export const Check = z.object({
  limit: z.number().int().min(0),
  refuse: fn<(env: Env) => string>(),
  verdict: fn<(input: { head: Buffer; ended: boolean; method: string; path: string; env: Env }) => Verdict>(),
});
export type Check = z.infer<typeof Check>;

const Method = z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
export const Route = z.object({
  /** `*` matches any method; otherwise the listed methods only. */
  methods: z.union([z.literal("*"), z.array(Method).min(1)]),
  /** A pattern: literal text, `:name` for one segment, `:name(.lit)?` for an optional suffix, and `*name` for the rest. */
  path: z.string().startsWith("/"),
  query: z.record(z.string(), z.string()).optional(),
  /** The name of one of `upstreams`. */
  upstream: z.string().min(1).optional(),
  /** A prefix removed from the path before the upstream call, for an API mounted under a path (`/api/v3`). */
  strip: z.string().optional(),
  operation: z.string().min(1),
  /** A template filled from the path's parameters, for the usage row's resource, for example `{owner}/{repo}`. */
  resource: z.string().optional(),
  auth: z.union([z.literal("bearer"), z.object({ basic: z.string() }), z.object({ header: z.string() })]).optional(),
  check: Check.optional(),
});
export type Route = z.infer<typeof Route>;

/** An env key a connector reads. `needed` keys must be set when the connector's host is set; `roles` are the processes that may read it. */
export const EnvEntry = z.object({
  schema: z.instanceof(z.ZodType),
  roles: z.array(Role).min(1),
  needed: z.boolean().optional(),
});
export type EnvEntry = z.infer<typeof EnvEntry>;

/** P15.1 D1: what a `user-host` connection seals: its upstream URL and one header, the value sealed with the URL. */
export const UserHostStored = z.object({
  url: UserUrl,
  header: z.object({ name: z.string().min(1), value: z.string().min(1) }),
});
export type UserHostStored = z.output<typeof UserHostStored>;
/** A hook refused: the status and message go to the client, and `breaks` (when set) marks the connection broken with that reason. */
export class ConnectorRefused extends Error {
  readonly status: number;
  readonly breaks: string | undefined;
  constructor(status: number, message: string, breaks?: string) {
    super(message);
    this.status = status;
    this.breaks = breaks;
  }
}

export type Coverage = { scope: unknown } | { reason: string };
/** A file a sandbox is given before its harness runs: an absolute path, its content and its mode (for example 755). */
export interface SandboxFile { path: string; content: string; mode: string }
/** A tool server a harness is given: its name, the gateway address it is reached at, and the headers that carry the placeholder (P15.1 D6). */
export interface ToolServer { name: string; url: string; headers: Record<string, string> }
export type Option = { id: number; name: string; items: { id: number; name: string }[] };
export interface Choice { group: number; items: number[]; access: string }
/** Sends one request to the connector's own service. Injected, so tests can stand in for the service. */
export type Send = typeof fetch;
/** A device flow (D10): start shows a code; poll says whether the person has authorized and what they may choose; finish saves the choice. */
export interface Device {
  start(send: Send): Promise<{ public: Record<string, unknown>; state: unknown; lifetime_ms: number }>;
  poll(state: unknown, send: Send): Promise<{ ready: false } | { ready: true; options: Option[]; access: string[]; note: string | null; state: unknown }>;
  finish(state: unknown, choice: Choice): Promise<{ account: string; details: unknown; access: string }>;
}
/** The connection a turn may use, as the planner reads it. */
export interface ToolConnection { id: string; account: string; sealed: Uint8Array | null; details: unknown; access: string }

/** The hooks of one connector, built for the process that runs them with that process's env (D5). A tool has `options`, `covers` and `sandbox`. */
export interface Hooks {
  /**
   * The answer to the definition's `internal` path: a POST from a sandbox that holds a placeholder for this connector, with the body it
   * sent (parsed as JSON). It returns the JSON answer, or throws a ConnectorRefused. It is never proxied to an upstream.
   */
  issue?(caller: Caller, body: unknown): Promise<unknown>;
  /** The canonical form of the connector's options (sorted lists, for example). */
  options?(raw: unknown): unknown;
  /** The narrowed scope when the connection covers the options, or the reason it does not. A turn takes the connection's own access. */
  covers?(connection: ToolConnection, options: unknown): Coverage;
  /** The sandbox's environment for one planned connector: its address and placeholder, never a credential (L1). */
  sandbox?(input: { address: string; placeholder: string; connection: ToolConnection; scope: unknown; session: string }): Record<string, string>;
  /** Files a sandbox needs for its tools, and the directories to put first on its PATH (a connector's helpers, such as a credential helper). */
  sandboxFiles?(input: { address: string; placeholder: string; connection: ToolConnection; scope: unknown; session: string }): { files: SandboxFile[]; path: string[] };
  /** Commands run in the sandbox after its files are placed and before the harness starts, with the sandbox's environment (session start, such as a token seed). */
  sandboxSetup?(input: { address: string; placeholder: string; connection: ToolConnection; scope: unknown; session: string }): string[];
  /** The servers a harness is told about for one planned connection: the gateway address and the placeholder, never the upstream (P15.1 D6). */
  servers?(input: { address: string; placeholder: string; connection: ToolConnection }): ToolServer[];
  device?: Device;
  /** For `upstream` connects: the account name, the stored upstream and the details to list, from the parsed input (P15.1 D1, D8). */
  store?(input: unknown): { account: string; stored: UserHostStored; details: Record<string, unknown> };
}

export const ConnectorDefinition = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,30}$/),
  /** `static` (default): every upstream is fixed in code or deploy env. `user-host` (P15.1 D2): the upstream is the connection's own stored URL. */
  kind: z.enum(["static", "user-host"]).default("static"),
  /** `host` (default): the request's host picks the connector. `host-and-connection` (P15.2 D11): one host for many connections; the path
   * names the connection, and it must be the placeholder's own. */
  addressing: z.enum(["host", "host-and-connection"]).default("host"),
  /** The env key that holds the public address a sandbox reaches. Absent: the connector is not served here. */
  host: z.string().optional(),
  /** Upstream name to the env key that holds its address. */
  upstreams: z.record(z.string(), z.string()),
  /** Path patterns refused before any route is matched, for paths that mint or manage credentials. */
  deny: z.array(z.string()).default([]),
  /** A path the gateway answers itself, with the hook `issue`, and never proxies (docs/tokens-on-demand.md). */
  internal: z.string().startsWith("/").optional(),
  routes: z.array(Route),
  /** `sealed`: the connection's sealed key is used for the proxied routes. `none`: there are no proxied routes, so no key is used. */
  credential: z.enum(["sealed", "none"]),
  /** The headers a placeholder may arrive in. They are never forwarded. */
  presentedIn: z.array(z.string()).default(["x-api-key", "authorization"]),
  /** Headers whose upstream addresses are rewritten to public ones: each upstream name maps to the suffix its public address adds. */
  rewrite: z.object({ headers: z.array(z.string()), to: z.record(z.string(), z.string()) }).optional(),
  /** The error body, with `{message}` and `{type}` placeholders, and the type of each status. */
  refusal: z.object({ body: z.unknown(), types: z.record(z.string(), z.string()).default({}) }),
  /** The messages the core sends when the connector cannot serve the request. `refused` is sent when the upstream refuses the token. */
  messages: z.object({ missing: z.string(), unreachable: z.string(), refused: z.string().optional() }),
  /** Response headers a `user-host` connector never relays: an upstream's auth challenge and its cookies (P15.1 D5). */
  stripResponse: z.array(z.string()).default([]),
  env: z.record(z.string(), EnvEntry),
  /** Whether a model connector's usage is metered as model usage; every other connector's as connector usage (P10.1 D10, P12.1 D11). */
  meter: z.enum(["model", "connector"]).default("connector"),
  /** How a connection is made: none, a hidden key, or a device flow (D10). */
  connect: z.enum(["none", "secret", "device", "upstream"]),
  /** For `upstream` connects (P15.1 D8): the fields the API takes for a connection, parsed by the connector. */
  input: z.custom<z.ZodType>((v) => v instanceof z.ZodType).optional(),
  /** For `upstream` connects: the fields a client asks for, in order. A `secret` field is typed hidden. The service lists them, so the CLI needs no list of its own. */
  fields: z.array(z.object({ name: z.string(), label: z.string(), secret: z.boolean().default(false) })).optional(),
  /** The connector's options, parsed by its own schema. Absent: the connector takes no options and is not wired by default. */
  options: z.custom<z.ZodType>((v) => v instanceof z.ZodType).optional(),
  /** The options a turn wires the connector with (P17.1 D2). Absent: the connector is not wired by default. */
  defaults: z.unknown().optional(),
  /** The noun for one connection per turn, as the planner names a skipped one. */
  unit: z.string().optional(),
  /** `one` (default): a turn uses one connection of the connector, and names the others. `all`: every usable connection is wired (P15.1 D3). */
  perTurn: z.enum(["one", "all"]).default("one"),
  /** Token shapes the credential scanner refuses (P17.2 D7). */
  secretPatterns: z.array(z.object({ kind: z.string(), re: z.instanceof(RegExp) })).default([]),
  hooks: fn<(env: Env) => Hooks>(),
});
export type Definition = z.infer<typeof ConnectorDefinition>;

/** Builds a definition with its hooks typed by the env keys it declares. */
export function defineConnector<E extends Record<string, EnvEntry>>(
  def: Omit<z.input<typeof ConnectorDefinition>, "env" | "hooks"> & { env: E; hooks: (env: { [K in keyof E]: z.output<E[K]["schema"]> }) => Hooks },
): Definition {
  return ConnectorDefinition.parse({ ...def, hooks: (env: Env) => def.hooks(env as never) });
}
