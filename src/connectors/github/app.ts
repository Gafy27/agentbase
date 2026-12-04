// GitHub's App: the JWT the App signs with its key, and the installation tokens minted for a scope (P12.1 D5, D6). Every call goes to
// a configured address, so tests can stand in for GitHub.

import { createSign } from "node:crypto";
import { z } from "zod";

export type Fetch = typeof fetch;

/** The App's JWT lives for this long, counted from a minute before now to allow for clock skew (GitHub's limit is ten minutes). */
const JWT_SKEW_S = 60;
const JWT_LIFE_S = 600;
/** A cached token is replaced this long before GitHub says it expires. */
const REFRESH_MS = 5 * 60_000;
const API_VERSION = "2022-11-28";
const USER_AGENT = "agentbase";
/** The permissions a coding agent needs (D5): contents for git, pull requests and issues. */
const PERMISSIONS = ["contents", "pull_requests", "issues"] as const;

/** A GitHub refusal: the installation is gone, suspended, or outside what the App may do. */
export class GitHubRefused extends Error {}

const b64 = (text: string) => Buffer.from(text).toString("base64url");

/** D6: the App signs a short JWT with its private key. This is the only use of the key. */
export function appJwt(appId: string, pem: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - JWT_SKEW_S;
  const body = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(JSON.stringify({ iat, exp: iat + JWT_LIFE_S, iss: appId }))}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(pem).toString("base64url")}`;
}

export const RepositoryRef = z.object({ id: z.number().int(), full_name: z.string() });
export type RepositoryRef = z.infer<typeof RepositoryRef>;

/** D6: what one token may touch. Repository ids come from the connection and the agent file; access is read or write. */
export const Scope = z.object({
  repositories: z.array(RepositoryRef).min(1),
  access: z.enum(["read", "write"]),
});
export type Scope = z.infer<typeof Scope>;

const Minted = z.object({ token: z.string().min(1), expires_at: z.string() });
export const Installation = z.object({ id: z.number().int(), app_id: z.number().int(), account: z.object({ login: z.string() }) });

export interface AppConfig { appId: string; pem: string; api: string; fetch: Fetch }

export const headers = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": API_VERSION, "user-agent": USER_AGENT, ...extra,
});
export const USER_AGENT_HEADER = { "user-agent": USER_AGENT };

/**
 * Returns a function that mints an installation token for a scope, reusing a cached one until it nears its expiry. The cache lives
 * in memory only (D6, L5). A refusal throws GitHubRefused and nothing is cached.
 */
export function minter(app: AppConfig): (installation: number, scope: Scope) => Promise<string> {
  const cache = new Map<string, { token: string; expires: number }>();
  return async (installation, scope) => {
    const key = `${installation}|${scope.access}|${scope.repositories.map((r) => r.id).sort((a, b) => a - b).join(",")}`;
    const hit = cache.get(key);
    if (hit && hit.expires - REFRESH_MS > Date.now()) return hit.token;
    const res = await app.fetch(new URL(`/app/installations/${installation}/access_tokens`, app.api), {
      method: "POST",
      headers: headers(appJwt(app.appId, app.pem), { "content-type": "application/json" }),
      body: JSON.stringify({ repository_ids: scope.repositories.map((r) => r.id), permissions: Object.fromEntries(PERMISSIONS.map((p) => [p, scope.access])) }),
    });
    if (!res.ok) throw new GitHubRefused(`GitHub refused installation ${installation} (${res.status})`);
    const minted = Minted.parse(await res.json());
    cache.set(key, { token: minted.token, expires: Date.parse(minted.expires_at) });
    return minted.token;
  };
}
