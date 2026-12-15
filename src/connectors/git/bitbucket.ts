// Bitbucket Cloud as a git provider: HTTP access token (or app password) over HTTPS.
// Git uses username `x-token-auth` and the token as the password (Atlassian HTTP access tokens).

import type { Auth } from "../../gateway/definition.ts";
import type { GitHttpsCredential, GitProvider } from "./provider.ts";

const HOSTS = ["bitbucket.org"] as const;

export const bitbucketGitProvider: GitProvider = {
  id: "bitbucket",
  hosts: () => [...HOSTS],
  httpsCredential(token: string): GitHttpsCredential {
    return { username: "x-token-auth", password: token };
  },
  proxyAuth(kind: "git" | "api"): Auth {
    return kind === "git" ? { basic: "x-token-auth" } : "bearer";
  },
  cacheEntry(token, details) {
    return { id: "bitbucket", hosts: this.hosts(details), username: "x-token-auth", token };
  },
};
