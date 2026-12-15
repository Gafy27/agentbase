// GitHub as a git provider: personal token, username x-access-token, gh CLI wrapper. github.com by default; a connection may name a
// GitHub Enterprise Server base URL, which git's helper answers for and gh is pointed at (GH_HOST, GH_ENTERPRISE_TOKEN).

import type { Auth } from "../../gateway/definition.ts";
import { forgeBase, forgeHost, storeForge, type GitCliIntegration, type GitHttpsCredential, type GitProvider } from "./provider.ts";

/** GitHub's public site. A connection with no base URL of its own uses it. */
export const GITHUB_DEFAULT_BASE = "https://github.com";
const PUBLIC_HOST = forgeHost(GITHUB_DEFAULT_BASE);

export const githubHosts = (details?: unknown): string[] => [forgeHost(forgeBase("github", GITHUB_DEFAULT_BASE, details))];

const cli: GitCliIntegration = {
  name: "gh",
  binary: "/usr/local/bin/gh",
  tokenEnv: "GH_TOKEN",
  wrapperSource(helperPath, hosts) {
    const dir = helperPath.slice(0, helperPath.lastIndexOf("/"));
    const host = hosts[0] ?? PUBLIC_HOST;
    // gh reads GH_TOKEN for github.com and GH_ENTERPRISE_TOKEN for any other host, which GH_HOST names.
    const token = host === PUBLIC_HOST
      ? ['GH_TOKEN=$("$dir/git-credential-agentbase" token github) || exit 1', "export GH_TOKEN"]
      : [`GH_HOST=${host}`, 'GH_ENTERPRISE_TOKEN=$("$dir/git-credential-agentbase" token github) || exit 1', "export GH_HOST GH_ENTERPRISE_TOKEN"];
    return [
      "#!/bin/sh",
      "# gh: each run gets the session's GitHub token for its own environment only (docs/connectors.md).",
      `dir=${dir}`,
      "real=",
      "IFS=:",
      "for d in $PATH; do",
      '  [ "$d/gh" = "$0" ] && continue',
      '  if [ -x "$d/gh" ]; then real="$d/gh"; break; fi',
      "done",
      "unset IFS",
      '[ -n "$real" ] || { echo "gh: the GitHub CLI is not installed" >&2; exit 127; }',
      ...token,
      'exec "$real" "$@"',
      "",
    ].join("\n");
  },
};

export const githubGitProvider: GitProvider = {
  id: "github",
  hosts: githubHosts,
  httpsCredential(token: string): GitHttpsCredential {
    return { username: "x-access-token", password: token };
  },
  proxyAuth(kind: "git" | "api"): Auth {
    return kind === "git" ? { basic: "x-access-token" } : "bearer";
  },
  cli,
  store: (input) => storeForge("github", GITHUB_DEFAULT_BASE, input, { publicAccount: "" }),
  cacheEntry(token, details) {
    return { id: "github", hosts: this.hosts(details), username: "x-access-token", token };
  },
};
