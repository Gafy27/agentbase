// GitLab as a git provider: access token (personal, project, group, or OAuth), username oauth2 over HTTPS,
// PRIVATE-TOKEN or Bearer for the API. gitlab.com by default; a connection may name a self-managed base URL.

import { z } from "zod";
import { UserUrl } from "../url.ts";
import { forgeBase, forgeHost, storeForge, type GitHttpsCredential, type GitProvider } from "./provider.ts";

/** GitLab's public site. A connection with no base URL of its own uses it. */
export const GITLAB_DEFAULT_BASE = "https://gitlab.com";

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

export const gitlabBaseUrl = (details?: unknown): string => forgeBase("gitlab", GITLAB_DEFAULT_BASE, details);

export const gitlabHosts = (details?: unknown): string[] => [forgeHost(gitlabBaseUrl(details))];

export const gitlabGitProvider: GitProvider = {
  id: "gitlab",
  hosts: gitlabHosts,
  httpsCredential(token: string): GitHttpsCredential {
    return { username: "oauth2", password: token };
  },
  store: (input) => storeForge("gitlab", GITLAB_DEFAULT_BASE, input),
  cacheEntry(token, details) {
    return { id: "gitlab", hosts: this.hosts(details), username: "oauth2", token };
  },
};

