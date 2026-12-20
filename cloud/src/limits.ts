// Rate limits (P6.2). Cloudflare's Rate Limiting binding counts a key before the request reaches a User object, so a limited request
// wakes nothing. /auth/* is limited per IP; every other route per bearer token, or per IP when the request carries no token. The
// limits are in wrangler.jsonc (the binding reads them from there), and this period must match them.
import { bearer } from "./access";
import { sha256Hex } from "./tokens";
import type { Env } from "./env";

/** The window of both bindings. Cloudflare accepts only 10 or 60 seconds, so this is the value that goes in Retry-After. */
export const RATE_LIMIT_PERIOD_SECONDS = 60;

/** True when the request is over its limit. The token is hashed before it becomes a key, so the binding never holds it. */
export async function overRateLimit(request: Request, env: Env, pathname: string): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (pathname.startsWith("/auth/")) return !(await env.AUTH_RATE_LIMITER.limit({ key: `ip:${ip}` })).success;
  const token = bearer(request);
  const key = token ? `token:${await sha256Hex(token)}` : `ip:${ip}`;
  return !(await env.API_RATE_LIMITER.limit({ key })).success;
}
