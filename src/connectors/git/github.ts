// GitHub as a git provider: a personal token, or the user token of a GitHub App sign-in (src/connectors/github/sign-in.ts); username
// x-access-token; gh CLI wrapper. github.com by default; a connection may name a GitHub Enterprise Server base URL, which git's helper
// answers for and gh is pointed at (GH_HOST, GH_ENTERPRISE_TOKEN).

import { z } from "zod";
import { forgeBase, forgeHost, storeForge, type GitCliIntegration, type GitHttpsCredential, type GitProvider, type GitRepo } from "./provider.ts";

/** GitHub's public site. A connection with no base URL of its own uses it. */
export const GITHUB_DEFAULT_BASE = "https://github.com";
const PUBLIC_HOST = forgeHost(GITHUB_DEFAULT_BASE);

/** The REST API of a GitHub base URL: api.github.com for the public site, `<base>/api/v3` for GitHub Enterprise Server. */
export const githubApiBase = (base: string): string => {
  const trimmed = base.replace(/\/+$/, "");
  return trimmed === GITHUB_DEFAULT_BASE ? "https://api.github.com" : `${trimmed}/api/v3`;
};

export const githubHosts = (details?: unknown): string[] => [forgeHost(forgeBase("github", GITHUB_DEFAULT_BASE, details))];

/** The pages of `user/repos` read for a pick: 100 repositories a page, so this shows up to 300 of the most recently updated. */
const REPO_PAGES = 3;

const GithubRepo = z.looseObject({ full_name: z.string(), clone_url: z.string(), default_branch: z.string(), private: z.boolean() });

/** The URL of the next page in a GitHub `Link` header, or null when there is none. */
export function nextPage(link: string | null): string | null {
  const next = link?.split(",").find((part) => /rel="next"/.test(part));
  return next?.match(/<([^>]+)>/)?.[1] ?? null;
}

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
  cli,
  store: (input) => storeForge("github", GITHUB_DEFAULT_BASE, input, { publicAccount: "" }),
  cacheEntry(token, details) {
    return { id: "github", hosts: this.hosts(details), username: "x-access-token", token };
  },
  // The repositories the token's user can reach, most recently updated first. A self-managed instance answers under /api/v3.
  async listRepos(token, details): Promise<GitRepo[]> {
    const base = forgeBase("github", GITHUB_DEFAULT_BASE, details);
    const api = githubApiBase(base);
    const repos: GitRepo[] = [];
    let url: string | null = `${api}/user/repos?per_page=100&sort=updated`;
    for (let page = 0; url !== null && page < REPO_PAGES; page++) {
      const res: Response = await fetch(url, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "agentbase" },
      });
      if (!res.ok) throw new Error(`GitHub refused the repository list (HTTP ${res.status})`);
      for (const repo of z.array(GithubRepo).parse(await res.json())) {
        repos.push({ full_name: repo.full_name, clone_url: repo.clone_url, default_branch: repo.default_branch, private: repo.private });
      }
      url = nextPage(res.headers.get("link"));
    }
    return repos;
  },
};
