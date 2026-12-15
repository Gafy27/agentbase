// GitLab as a git provider: access token (personal, project, group, or OAuth), username oauth2 over HTTPS,
// PRIVATE-TOKEN or Bearer for the API. gitlab.com by default; a connection may name a self-managed base URL.

import { z } from "zod";
import type { Auth } from "../../gateway/definition.ts";
import { UserUrl } from "../../gateway/ssrf.ts";
import type { GitHttpsCredential, GitProvider } from "./provider.ts";

const DEFAULT_BASE = "https://gitlab.com";

/** Connection details for GitLab: provider id and the forge's base URL. */
export const GitLabDetails = z.strictObject({
  provider: z.literal("gitlab"),
  base_url: z.url(),
});
export type GitLabDetails = z.infer<typeof GitLabDetails>;

/** Optional base_url on connect; the token is always required (API parses key separately). */
export const GitLabConnectFields = z.strictObject({
  key: z.string().min(1),
  base_url: UserUrl.optional(),
});

export function gitlabBaseUrl(details?: unknown): string {
  const parsed = GitLabDetails.safeParse(details);
  return parsed.success ? parsed.data.base_url.replace(/\/$/, "") : DEFAULT_BASE;
}

export function gitlabHosts(details?: unknown): string[] {
  return [new URL(gitlabBaseUrl(details)).host];
}

export const gitlabGitProvider: GitProvider = {
  id: "gitlab",
  hosts: gitlabHosts,
  httpsCredential(token: string): GitHttpsCredential {
    return { username: "oauth2", password: token };
  },
  /** Git uses basic oauth2; the API accepts PRIVATE-TOKEN (preferred) or Bearer. */
  proxyAuth(kind: "git" | "api"): Auth {
    return kind === "git" ? { basic: "oauth2" } : { header: "PRIVATE-TOKEN" };
  },
  store(input) {
    const parsed = GitLabConnectFields.parse(input);
    const base_url = (parsed.base_url ?? DEFAULT_BASE).replace(/\/$/, "");
    return {
      account: new URL(base_url).host,
      plain: parsed.key,
      details: { provider: "gitlab" as const, base_url },
    };
  },
  cacheEntry(token, details) {
    return { id: "gitlab", hosts: this.hosts(details), username: "oauth2", token };
  },
};

/** Bearer is an accepted API alternative; tests and callers that prefer it use this. */
export const gitlabApiBearerAuth = (): Auth => "bearer";
