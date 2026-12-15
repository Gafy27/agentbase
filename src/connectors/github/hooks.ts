// GitHub's hooks (docs/connectors.md): options and coverage. The token, git's helper and gh's wrapper are placed by the shared git
// assembly (src/connectors/git/sandbox.ts) at launch, from the git provider registry.

import { z } from "zod";
import type { Hooks } from "../../gateway/definition.ts";

/** A personal token covers what it was granted when it was made, so there are no options to choose. */
export const GitHubOptions = z.strictObject({});

export function githubHooks(): Hooks {
  return {
    options: (raw) => GitHubOptions.parse(raw),
    covers: () => ({ scope: {} }),
  };
}
