// The model proxy (P10.1). A sandbox holds a placeholder and this service's address, never a model credential. The proxy
// finds whose subscription pays for the placeholder's turn, opens it, and relays the request to the provider with the real
// credential, streaming both ways without reading either body (D3, D4, D7, L3, L4). It reads Postgres and the vault key only.

import http from "node:http";
import https from "node:https";
import { z } from "zod";
import { Payer, payerFor, ProxiedProvider, SubscriptionUsers } from "../credentials/credentials.ts";
import { open, VaultKey } from "../credentials/vault.ts";
import { Placeholder } from "../storage/entities.ts";
import { modelCaller, recordModelUsage, type Db } from "../storage/store.ts";

export const ProxyConfig = z.object({
  AGENTBASE_SECRET_KEY: VaultKey,
  AGENTBASE_SUBSCRIPTION_USERS: SubscriptionUsers,
  AGENTBASE_ANTHROPIC_UPSTREAM: z.url().default("https://api.anthropic.com"),
  /** D9: requests in flight per credential. The owner sets and measures it (B-79). */
  AGENTBASE_PROXY_MAX_IN_FLIGHT: z.coerce.number().int().positive().default(8),
  /** D7: the longest one request may run. */
  AGENTBASE_PROXY_REQUEST_MS: z.coerce.number().int().positive().default(600_000),
  AGENTBASE_PROXY_RETRY_AFTER_S: z.coerce.number().int().positive().default(1),
});
export type ProxyConfig = z.output<typeof ProxyConfig>;

/** What a provider's route needs: the paths it allows, the headers that carry the client's credential, and how each kind of real one is sent. */
interface Profile {
  upstream: string;
  routes: z.ZodEnum<Record<string, string>>;
  credentialHeaders: string[];
  authorize: Record<Payer, (token: string) => Record<string, string>>;
}

/** The provider-shaped refusals (D5). The harness reads these as the provider's own errors. */
const REFUSALS = { authentication_error: 401, permission_error: 403, not_found_error: 404, rate_limit_error: 429, api_error: 502 } as const;

function refuse(res: http.ServerResponse, type: keyof typeof REFUSALS, message: string, headers: http.OutgoingHttpHeaders = {}) {
  res.writeHead(REFUSALS[type], { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

export function createProxy(db: Db, cfg: ProxyConfig): http.Server {
  // D5: the Messages path and the token-count path only. A subscription token goes upstream as a bearer and an org key as
  // x-api-key (P9.1 D3); every other header, anthropic-beta and anthropic-version included, passes unchanged.
  const profiles: Record<ProxiedProvider, Profile> = {
    anthropic: {
      upstream: cfg.AGENTBASE_ANTHROPIC_UPSTREAM,
      routes: z.enum(["/v1/messages", "/v1/messages/count_tokens"]),
      credentialHeaders: ["authorization", "x-api-key"],
      authorize: { subscription: (token) => ({ authorization: `Bearer ${token}` }), api_key: (token) => ({ "x-api-key": token }) },
    },
  };
  const inFlight = new Map<string, number>();

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const started = Date.now();
    const path = new URL(req.url ?? "/", "http://proxy").pathname;
    const given = Placeholder.safeParse(req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /i, ""));
    const caller = given.success ? await modelCaller(db, given.data) : null;
    if (!caller) return refuse(res, "authentication_error", "unknown placeholder, or its turn is over");
    const profile = profiles[caller.provider];
    const route = profile.routes.safeParse(path);
    if (req.method !== "POST" || !route.success) return refuse(res, "not_found_error", "no such route");
    // P9.1 D3: the sender's subscription pays when the operator allows it, else the org's key. A removed member's does not count.
    const allowed = caller.user_id !== null && cfg.AGENTBASE_SUBSCRIPTION_USERS.includes(caller.user_id);
    const payer = payerFor({ subscription: caller.subscription !== null, allowed, api_key: caller.api_key !== null });
    const sealed = payer && { subscription: caller.subscription, api_key: caller.api_key }[payer];
    if (!payer || !sealed) {
      return refuse(res, caller.subscription && !allowed ? "permission_error" : "authentication_error",
        caller.subscription && !allowed ? "subscription routing is not enabled" : "the subscription is missing or expired, and the org has no key");
    }

    const credential = `${payer === "subscription" ? caller.user_id : caller.org_id}:${caller.provider}`;
    if ((inFlight.get(credential) ?? 0) >= cfg.AGENTBASE_PROXY_MAX_IN_FLIGHT) {
      return refuse(res, "rate_limit_error", "too many requests in flight", { "retry-after": String(cfg.AGENTBASE_PROXY_RETRY_AFTER_S) });
    }
    inFlight.set(credential, (inFlight.get(credential) ?? 0) + 1);

    const target = new URL(path, profile.upstream);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name !== "host" && !profile.credentialHeaders.includes(name)));
    let bytesIn = 0, bytesOut = 0, ttfb: number | null = null;
    req.on("data", (chunk: Buffer) => { bytesIn += chunk.length; });
    const upstream = (target.protocol === "https:" ? https : http).request(target, {
      method: req.method,
      headers: { ...headers, ...profile.authorize[payer](open(cfg.AGENTBASE_SECRET_KEY, Buffer.from(sealed))) },
      signal: AbortSignal.timeout(cfg.AGENTBASE_PROXY_REQUEST_MS),
    }, (answer) => {
      ttfb = Date.now() - started;
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.on("data", (chunk: Buffer) => { bytesOut += chunk.length; });
      answer.on("error", () => res.destroy());
      answer.pipe(res);
    });
    upstream.on("error", () => (res.headersSent ? res.destroy() : refuse(res, "api_error", "the model provider could not be reached")));
    req.pipe(upstream);
    res.on("close", () => {
      upstream.destroy();
      inFlight.set(credential, (inFlight.get(credential) ?? 1) - 1);
      // D10: numbers only.
      recordModelUsage(db, {
        message_id: caller.message_id, provider: caller.provider, route: route.data, status: res.statusCode,
        ttfb_ms: ttfb, total_ms: Date.now() - started, bytes_in: bytesIn, bytes_out: bytesOut,
      }).catch(console.error);
    });
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (res.headersSent) res.destroy();
      else refuse(res, "api_error", "proxy error");
    });
  });
}
