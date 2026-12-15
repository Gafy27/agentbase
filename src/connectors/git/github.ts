// GitHub as a git provider: personal token, username x-access-token, gh CLI wrapper. Hosts: github.com only.

import type { Auth } from "../../gateway/definition.ts";
import type { GitCliIntegration, GitHttpsCredential, GitProvider } from "./provider.ts";

const HOSTS = ["github.com"] as const;

const cli: GitCliIntegration = {
  name: "gh",
  binary: "/usr/local/bin/gh",
  tokenEnv: "GH_TOKEN",
  wrapperSource(helperPath) {
    const dir = helperPath.slice(0, helperPath.lastIndexOf("/"));
    return `#!/bin/sh
# gh: each run gets the session's GitHub token for its own environment only (docs/tokens-on-demand.md).
dir=${dir}
real=
IFS=:
for d in $PATH; do
  [ "$d/gh" = "$0" ] && continue
  if [ -x "$d/gh" ]; then real="$d/gh"; break; fi
done
unset IFS
[ -n "$real" ] || { echo "gh: the GitHub CLI is not installed" >&2; exit 127; }
GH_TOKEN=$("$dir/git-credential-agentbase" token github) || exit 1
export GH_TOKEN
exec "$real" "$@"
`;
  },
};

export const githubGitProvider: GitProvider = {
  id: "github",
  hosts: () => [...HOSTS],
  httpsCredential(token: string): GitHttpsCredential {
    return { username: "x-access-token", password: token };
  },
  proxyAuth(kind: "git" | "api"): Auth {
    return kind === "git" ? { basic: "x-access-token" } : "bearer";
  },
  cli,
  cacheEntry(token, details) {
    return { id: "github", hosts: this.hosts(details), username: "x-access-token", token };
  },
};
