// The git provider interface: hosts, HTTPS credential shape, proxy auth, CLI, and how a connection's secret is stored.
// Sandbox credential injection and any proxied route auth go through this interface; shared code names no host.

import type { Auth } from "../../gateway/definition.ts";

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
  /** Shell source of the wrapper; `helperPath` is the credential helper that prints the token. */
  wrapperSource(helperPath: string): string;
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
