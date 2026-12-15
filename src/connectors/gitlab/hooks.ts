// GitLab's hooks: options, coverage, and directStore for an optional base_url. The token and git's helper are placed by the shared git assembly (src/connectors/git/sandbox.ts) at launch.

import { z } from "zod";
import type { Hooks } from "../../gateway/definition.ts";
import { gitlabGitProvider } from "../git/gitlab.ts";

export const GitLabOptions = z.strictObject({});

export function gitlabHooks(): Hooks {
  return {
    options: (raw) => GitLabOptions.parse(raw),
    covers: () => ({ scope: {} }),
    directStore: (input) => gitlabGitProvider.store!(input),
  };
}
