// Bitbucket as a git provider: an HTTP access token (or app password) over HTTPS. Bitbucket Cloud (bitbucket.org) by default, where git
// uses username `x-token-auth` and the token as the password; a connection may name a Bitbucket Data Center base URL and the username
// its token belongs to.

import type { Auth } from "../../gateway/definition.ts";
import { forgeBase, forgeDetails, forgeHost, storeForge, type GitHttpsCredential, type GitProvider } from "./provider.ts";

/** Bitbucket Cloud. A connection with no base URL of its own uses it. */
export const BITBUCKET_DEFAULT_BASE = "https://bitbucket.org";
/** The username Atlassian HTTP access tokens take over HTTPS, when the connection names none. */
const TOKEN_USER = "x-token-auth";

export const bitbucketBaseUrl = (details?: unknown): string => forgeBase("bitbucket", BITBUCKET_DEFAULT_BASE, details);

/** True when the connection is a Data Center (self-hosted) one, whose REST API sits under its own base URL. */
export const isBitbucketDataCenter = (details?: unknown): boolean => bitbucketBaseUrl(details) !== BITBUCKET_DEFAULT_BASE;

const username = (details?: unknown): string => forgeDetails("bitbucket", details)?.username ?? TOKEN_USER;

export const bitbucketGitProvider: GitProvider = {
  id: "bitbucket",
  hosts: (details) => [forgeHost(bitbucketBaseUrl(details))],
  httpsCredential(token: string): GitHttpsCredential {
    return { username: TOKEN_USER, password: token };
  },
  proxyAuth(kind: "git" | "api"): Auth {
    return kind === "git" ? { basic: TOKEN_USER } : "bearer";
  },
  store: (input) => storeForge("bitbucket", BITBUCKET_DEFAULT_BASE, input, { username: true, publicAccount: "" }),
  cacheEntry(token, details) {
    return { id: "bitbucket", hosts: this.hosts(details), username: username(details), token };
  },
};
