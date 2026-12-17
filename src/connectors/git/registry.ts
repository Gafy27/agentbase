// The git provider registry. Shared sandbox injection and proxy auth look up providers here; nothing else hardcodes a forge.

import { bitbucketGitProvider } from "./bitbucket.ts";
import { githubGitProvider } from "./github.ts";
import { gitlabGitProvider } from "./gitlab.ts";
import type { GitProvider } from "./provider.ts";

/** Every registered git provider, in stable order. */
export const gitProviders: readonly GitProvider[] = [githubGitProvider, gitlabGitProvider, bitbucketGitProvider];

/** The forge a repo pick lists when none is named (`--pick`, GET /git/repos). */
export const DEFAULT_GIT_PROVIDER = "github";

const byId = new Map(gitProviders.map((p) => [p.id, p]));

export function gitProvider(id: string): GitProvider | undefined {
  return byId.get(id);
}

/** Whether this connector name is a registered git provider. */
export function isGitProvider(id: string): boolean {
  return byId.has(id);
}

/** The provider that serves `host`, given optional connection details for self-managed forges. First match wins. */
export function gitProviderForHost(host: string, detailsById: Record<string, unknown> = {}): GitProvider | undefined {
  const needle = host.toLowerCase();
  return gitProviders.find((p) => p.hosts(detailsById[p.id]).some((h) => h.toLowerCase() === needle));
}
