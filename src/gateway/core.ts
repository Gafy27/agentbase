// The gateway core (P15.2 D1, D4, D5, D6, L1-L5). One pipeline for every connector: the request's host picks a definition, the
// placeholder is checked against it, a route is matched and its check runs, the credential is resolved, and the request is relayed.
// The core names no connector; everything a connector is comes from its definition.

import http from "node:http";
import { z } from "zod";
import { open } from "../credentials/vault.ts";
import { breakToolConnection, placeholderCaller, type Db } from "../storage/store.ts";
import { Caller, Placeholder } from "../storage/entities.ts";
import { ConnectorRefused, UserHostStored, type Auth, type Definition, type Env, type Hooks, type Route } from "./definition.ts";
import { envOf, served } from "./config.ts";
import { compileRoutes, findRoute, fill, type Compiled } from "./match.ts";
import { PLAIN_REFUSAL, refuse, shapeOf, type Shape } from "./refuse.ts";
import { defaultOpener, readBody, relay, Slots, type Opener, type Pin, type Refusal } from "./relay.ts";
import { guard, systemResolver, type Resolver } from "./ssrf.ts";
import { registry } from "./registry.ts";

/** The tuning knobs of the gateway as a whole (P12.1 D9, D7). Each process that serves connectors parses them. */
export const GatewayTuning = z.object({
  /** D9: requests in flight per credential. The owner sets and measures it (B-79). */
  AGENTBASE_PROXY_MAX_IN_FLIGHT: z.coerce.number().int().positive().default(8),
  /** D7: the longest one request may run. */
  AGENTBASE_PROXY_REQUEST_MS: z.coerce.number().int().positive().default(600_000),
  AGENTBASE_PROXY_RETRY_AFTER_S: z.coerce.number().int().positive().default(1),
});

/** The largest body an internal path reads: a request names a few repositories, so this is far more than it needs. */
const INTERNAL_LIMIT = 16 * 1024;

/** The keys the core itself reads, from the process's config. Everything else the core learns from the definitions. */
/** The process has parsed the vault key already (VaultKey gives a Buffer), so the core checks that it holds one. */
const GatewayKeys = GatewayTuning.extend({ AGENTBASE_SECRET_KEY: z.custom<Buffer>((v) => Buffer.isBuffer(v)) });

/** What the core holds for one served definition: its hooks, its routes and its refusal shape, all built once. */
interface Served { def: Definition; hooks: Hooks; env: Env; compiled: Compiled; shape: Shape; upstreams: Record<string, string> }

/** The request's headers without the placeholder, any address the client named itself (L1), or a header the gateway is about to set (P15.1 D5). */
const forwarded = (req: http.IncomingMessage, def: Definition, owned: string[]): http.OutgoingHttpHeaders =>
  Object.fromEntries(Object.entries(req.headers).filter(([name]) => name !== "host" && !def.presentedIn.includes(name) && !owned.includes(name)));

/** The response headers a connector never relays (P15.1 D5): the names in the definition, removed from the upstream's answer. */
const withoutHeaders = (headers: http.OutgoingHttpHeaders, names: string[]): http.OutgoingHttpHeaders =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name)));

/** P15.1 D5: an upstream redirect is a failure and is never followed; an auth refusal breaks the connection, so later turns skip it. */
const judge = (def: Definition, status: number): Refusal | null => {
  if (status >= 300 && status < 400) return { status: 502, message: def.messages.unreachable };
  if (status === 401 || status === 403) {
    const message = def.messages.refused ?? def.messages.unreachable;
    return { status, message, breaks: message };
  }
  return null;
};

/** The upstream a user-host connection's sealed blob names, or null when the blob is not one (P15.1 D1). */
const storedOf = (plain: string): UserHostStored | null => {
  try {
    const parsed = UserHostStored.safeParse(JSON.parse(plain));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

/** What the core reaches outside itself: the resolver for addresses and the opener for requests. Tests inject them (P15.1 D4). */
export interface Seams { resolve?: Resolver; opener?: Opener }

/** A credential for one request: its token and slot, how it is presented, and, for a user-host connection, the upstream it names. */
interface Cred { token: string; slot: string; auth: Auth; target?: URL }

/** A raw request path with an empty segment or a dot segment is refused before routing, as is an absolute-form target (P12.1 D10). */
export const unsafeTarget = (rawUrl: string): boolean => rawUrl.startsWith("http") || /\/\/|\/\.\.?(\/|$)/.test(rawUrl.split("?")[0]!);

/**
 * What a client presents as its placeholder, in the headers a definition lists: a header's value, or for `authorization` a bearer,
 * `token` value or the password of a basic credential (a basic credential carries the placeholder as its password). Returns the first one with a
 * placeholder's shape, or undefined.
 */
export function presented(headers: http.IncomingHttpHeaders, names: string[]): string | undefined {
  const candidates: unknown[] = [];
  for (const name of names) {
    if (name !== "authorization") { candidates.push(headers[name]); continue; }
    const auth = String(headers.authorization ?? "");
    candidates.push(auth.replace(/^(Bearer|token)\s+/i, ""));
    if (/^Basic\s+/i.test(auth)) candidates.push(Buffer.from(auth.replace(/^Basic\s+/i, ""), "base64").toString("utf8").split(":").pop());
  }
  return candidates.map(String).find((c) => Placeholder.safeParse(c).success);
}

/** The headers that carry an upstream's own address are rewritten to the public one, so a client follows the gateway (D7, L4). */
const rewriteAddresses = (headers: http.IncomingHttpHeaders, names: string[], pairs: [from: string, to: string][]): http.OutgoingHttpHeaders => {
  const out: http.OutgoingHttpHeaders = { ...headers };
  for (const name of names) {
    const value = headers[name];
    if (typeof value === "string") out[name] = pairs.reduce((text, [from, to]) => text.replaceAll(from, to), value);
  }
  return out;
};

const applyAuth = (headers: http.OutgoingHttpHeaders, auth: Auth, token: string): http.OutgoingHttpHeaders => {
  if (auth === "bearer") return { ...headers, authorization: `Bearer ${token}` };
  if ("basic" in auth) return { ...headers, authorization: `Basic ${Buffer.from(`${auth.basic}:${token}`).toString("base64")}` };
  return { ...headers, [auth.header]: token };
};

const trimSlash = (url: string) => url.replace(/\/$/, "");

export function createGateway(db: Db, cfg: Record<string, unknown>, defs: Definition[] = registry, seams: Seams = {}): http.Server {
  const knobs = GatewayKeys.parse(cfg);
  const resolve = seams.resolve ?? systemResolver;
  const opener = seams.opener ?? defaultOpener;
  const byHost = new Map<string, Served>();
  for (const def of served(defs, cfg)) {
    const env = envOf(def, cfg);
    const host = new URL(String(cfg[def.host!])).host;
    const taken = byHost.get(host);
    if (taken) throw new Error(`${def.name} and ${taken.def.name} both name the host ${host}`);
    byHost.set(host, {
      def, env, hooks: def.hooks(env), compiled: compileRoutes(def.routes, def.deny),
      shape: shapeOf(def.refusal.body, def.refusal.types), upstreams: def.upstreams,
    });
  }
  const slots = new Slots(knobs.AGENTBASE_PROXY_MAX_IN_FLIGHT);
  const upstreamOf = (s: Served, name: string) => String(cfg[s.upstreams[name]!]);

  /** The credential a proxied route uses (D4): the connection's sealed key. */
  async function credential(s: Served, route: Route, caller: Caller): Promise<Cred | ConnectorRefused> {
    if (!caller.connection_id || !caller.connection_sealed) return new ConnectorRefused(401, s.def.messages.missing);
    const plain = open(knobs.AGENTBASE_SECRET_KEY, Buffer.from(caller.connection_sealed));
    if (s.def.kind === "user-host") {
      const stored = storedOf(plain);
      if (!stored) return new ConnectorRefused(401, s.def.messages.missing);
      return { token: stored.header.value, slot: caller.connection_id, auth: { header: stored.header.name }, target: new URL(stored.url) };
    }
    return { token: plain, slot: caller.connection_id, auth: route.auth! };
  }

  /** The internal path: the hook reads the caller's placeholder and the body, and its JSON answer goes back. Nothing is proxied. */
  async function answerInternal(req: http.IncomingMessage, res: http.ServerResponse, s: Served, caller: Caller): Promise<void> {
    const raw = await readBody(req, (_head, ended) => (ended ? "ok" : "more"), INTERNAL_LIMIT);
    if (!raw) return refuse(res, s.shape, 413, "the request body is too large");
    let body: unknown;
    try { body = JSON.parse(raw.head.toString("utf8") || "null"); } catch { return refuse(res, s.shape, 400, "the request body is not JSON"); }
    try {
      const answer = await s.hooks.issue!(caller, body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    } catch (err) {
      if (err instanceof ConnectorRefused) {
        if (err.breaks && caller.connection_id) await breakToolConnection(db, caller.user_id, caller.connection_id, err.breaks);
        return refuse(res, s.shape, err.status, err.message);
      }
      throw err;
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const s = byHost.get(req.headers.host ?? "");
    if (!s) return refuse(res, shapeOf(PLAIN_REFUSAL), 404, "unknown host");
    const rawUrl = req.url ?? "/";
    if (unsafeTarget(rawUrl)) return refuse(res, s.shape, 400, "unsafe request path");
    const url = new URL(rawUrl, "http://gateway");
    const placeholder = presented(req.headers, s.def.presentedIn);
    const caller = placeholder ? placeholderCaller(db, placeholder) : null;
    if (!caller) return refuse(res, s.shape, 401, "unknown placeholder, or its turn is over");
    // L2: a placeholder works only on the connector it was minted for, so a copy cannot reach another connector's host.
    if (caller.connector !== s.def.name) return refuse(res, s.shape, 401, "this placeholder belongs to another connector");
    if (s.def.internal !== undefined && url.pathname === s.def.internal) {
      if (req.method !== "POST" || !s.hooks.issue) return refuse(res, s.shape, 405, "this path takes POST only");
      return answerInternal(req, res, s, caller);
    }
    const hit = findRoute(s.compiled, req.method ?? "", url);
    if (!hit) return refuse(res, s.shape, 404, "no such route");
    const { route } = hit;
    // P15.2 D11, L2: with one host for many connections, the connection the path names must be the placeholder's own.
    if (s.def.addressing === "host-and-connection" && hit.params.connection !== caller.connection_id) {
      return refuse(res, s.shape, 401, "this placeholder is not for that connection");
    }

    // Writes are checked before any credential is minted or byte is sent (L5). A check reads only as much of the body as it needs.
    let read: { head: Buffer; ended: boolean } | undefined;
    if (route.check) {
      const check = route.check;
      const verdict = (head: Buffer, ended: boolean) => check.verdict({ head, ended, method: req.method ?? "", path: url.pathname, env: s.env });
      const first = verdict(Buffer.alloc(0), false);
      if (first === "refuse") return refuse(res, s.shape, 403, check.refuse(s.env));
      if (first === "more") {
        read = (await readBody(req, verdict, check.limit)) ?? undefined;
        if (!read) return refuse(res, s.shape, 403, check.refuse(s.env));
      }
    }

    const cred = await credential(s, route, caller);
    if (cred instanceof ConnectorRefused) {
      if (cred.breaks && caller.connection_id) await breakToolConnection(db, caller.user_id, caller.connection_id, cred.breaks);
      return refuse(res, s.shape, cred.status, cred.message);
    }
    // P15.1 D4, L3: a user-host address is checked on every request, after DNS and for an IP literal. The request then goes to the address
    // that passed, so a later answer from DNS cannot move it.
    let pin: Pin | undefined;
    if (cred.target) {
      const verdict = await guard.pin(cred.target.hostname, resolve);
      if (!verdict.ok) return refuse(res, s.shape, 502, s.def.messages.unreachable);
      pin = { address: verdict.address, family: verdict.family };
    }
    if (!slots.take(cred.slot)) return refuse(res, s.shape, 429, "too many requests in flight", { "retry-after": String(knobs.AGENTBASE_PROXY_RETRY_AFTER_S) });

    const pairs = s.def.rewrite
      ? Object.entries(s.def.rewrite.to).map(([name, suffix]): [string, string] => [trimSlash(upstreamOf(s, name)), `${trimSlash(String(cfg[s.def.host!]))}${suffix}`])
      : [];
    const path = url.pathname.slice(route.strip?.length ?? 0) + url.search;
    // A header the gateway sets is never taken from the client (P15.1 D5).
    const owned = typeof cred.auth === "object" && "header" in cred.auth ? [cred.auth.header.toLowerCase()] : [];
    relay({
      req, res, read, requestMs: knobs.AGENTBASE_PROXY_REQUEST_MS, release: () => slots.release(cred.slot),
      target: cred.target ?? new URL(path, upstreamOf(s, route.upstream!)),
      headers: applyAuth(forwarded(req, s.def, owned), cred.auth, cred.token),
      rewrite: (h) => withoutHeaders(s.def.rewrite ? rewriteAddresses(h, s.def.rewrite.headers, pairs) : h, s.def.stripResponse),
      fail: () => refuse(res, s.shape, 502, s.def.messages.unreachable),
      open: opener, pin,
      judge: cred.target ? (status) => judge(s.def, status) : undefined,
      refuse: async (r) => {
        if (r.breaks && caller.connection_id) await breakToolConnection(db, caller.user_id, caller.connection_id, r.breaks);
        refuse(res, s.shape, r.status, r.message);
      },
    });
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (res.headersSent) res.destroy();
      else refuse(res, shapeOf(PLAIN_REFUSAL), 502, "proxy error");
    });
  });
}
