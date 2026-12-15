// The git provider interface: hosts, HTTPS credential shape, proxy auth, CLI, and how a connection's secret is stored.
// Sandbox credential injection and any proxied route auth go through this interface; shared code names no host.

import { z } from "zod";
import type { Auth } from "../../gateway/definition.ts";
import { UserUrl } from "../../gateway/ssrf.ts";

/** How git over HTTPS presents a credential (username + password/token). */
export interface GitHttpsCredential {
  username: string;
  password: string;
}

/** Optional CLI wrapper a provider installs in the sandbox (gh for GitHub). */
export interface GitCliIntegration {
  /** Binary name on PATH (for example `gh`). Written under the helper dir so a session needs no root. */
  name: string;
  /** Absolute path for a best-effort system copy (for example /usr/local/bin/gh), for plain shells. */
  binary: string;
  /** Env var the real CLI reads for its token. */
  tokenEnv: string;
  /** Shell source of the wrapper; `helperPath` is the credential helper that prints the token, `hosts` the connection's forge hosts. */
  wrapperSource(helperPath: string, hosts: readonly string[]): string;
}

/** One entry written into the sandbox's token cache for a connected provider. */
export interface GitCacheEntry {
  id: string;
  hosts: string[];
  username: string;
  token: string;
}

/**
 * A git forge provider. Implementations live beside their connectors; the registry is the only shared lookup.
 * `credential` for the connector stays `direct` today: the sealed token is opened at launch and placed in the sandbox cache.
 * `proxyAuth` is what a proxied route would inject when that connector serves through the gateway.
 */
export interface GitProvider {
  /** Matches the connector name (github, gitlab). */
  readonly id: string;
  /** Hostnames this provider answers for, given the connection's stored details (self-managed base URL, etc.). */
  hosts(details?: unknown): string[];
  /** HTTPS git username/password shape for a real token (or placeholder). */
  httpsCredential(token: string): GitHttpsCredential;
  /** Auth the gateway injects for a proxied git or API request. */
  proxyAuth(kind: "git" | "api"): Auth;
  /** Optional forge CLI wrapper. */
  readonly cli?: GitCliIntegration;
  /**
   * How a secret connect with optional extra fields becomes a stored connection.
   * Absent: seal the key alone with an empty account (GitHub).
   */
  store?(input: { key: string } & Record<string, unknown>): { account: string; plain: string; details: Record<string, unknown> };
  /** Cache entry written into the sandbox for this connection. */
  cacheEntry(token: string, details?: unknown): GitCacheEntry;
}

/**
 * A forge connection's stored details: the provider, the forge's base URL (a self-managed instance: GitHub Enterprise Server, GitLab
 * self-managed, Bitbucket Data Center), and the git username where the forge takes the person's own.
 */
export const ForgeDetails = z.strictObject({
  provider: z.string(),
  base_url: z.url(),
  username: z.string().min(1).optional(),
});
export type ForgeDetails = z.infer<typeof ForgeDetails>;

/** The details a connection of provider `id` stored, or null for one stored before forges took a base URL (it uses the default). */
export function forgeDetails(id: string, details?: unknown): ForgeDetails | null {
  const parsed = ForgeDetails.safeParse(details);
  return parsed.success && parsed.data.provider === id ? parsed.data : null;
}

/** The forge's base URL, without a trailing slash: the connection's own, else the provider's public default. */
export const forgeBase = (id: string, defaultBase: string, details?: unknown): string =>
  (forgeDetails(id, details)?.base_url ?? defaultBase).replace(/\/+$/, "");

/** The host git and the forge's CLI talk to for a base URL. */
export const forgeHost = (base: string): string => new URL(base).host;

/**
 * A secret connect for a forge: the token, an optional base URL (default `defaultBase`), and an optional username when `username` is
 * allowed. Empty fields count as absent. The account is the forge's host, except that `publicAccount` names the one a connection to the
 * public default keeps (GitHub and Bitbucket stored theirs as "" before they took a base URL, so a reconnect replaces it).
 */
export function storeForge(id: string, defaultBase: string, input: { key: string } & Record<string, unknown>, opts: { username?: boolean; publicAccount?: string } = {}) {
  const fields = z.strictObject({
    key: z.string().min(1),
    base_url: UserUrl.optional(),
    ...(opts.username ? { username: z.string().min(1).optional() } : {}),
  });
  const given = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== "" && v !== undefined));
  const parsed = fields.parse(given) as { key: string; base_url?: string; username?: string };
  const base_url = (parsed.base_url ?? defaultBase).replace(/\/+$/, "");
  return {
    account: base_url === defaultBase.replace(/\/+$/, "") && opts.publicAccount !== undefined ? opts.publicAccount : forgeHost(base_url),
    plain: parsed.key,
    details: { provider: id, base_url, ...(parsed.username ? { username: parsed.username } : {}) },
  };
}
