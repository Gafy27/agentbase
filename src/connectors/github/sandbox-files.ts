// Re-exports and GitHub-shaped aliases for the shared git helper (docs/tokens-on-demand.md).
// Prefer src/connectors/git/sandbox.ts for new code; these names keep existing tests stable.

import { githubGitProvider } from "../git/github.ts";
import {
  CACHE_DIR as GIT_CACHE_DIR,
  GIT_HELPER,
  GIT_HELPER_SOURCE,
  GIT_SYSTEM_CONFIG,
  HELPER_DIR,
  assembleGitSandbox,
} from "../git/sandbox.ts";

export { GIT_HELPER, GIT_HELPER_SOURCE, GIT_SYSTEM_CONFIG, HELPER_DIR };

/** Legacy single-file path tests may still mention; the launch writes under the shared git cache dir. */
export const CACHE_DIR = GIT_CACHE_DIR;
export const CACHE_FILE = `${GIT_CACHE_DIR}/github.json`;

export const GH_WRAPPER = githubGitProvider.cli!.binary;

export const GH_WRAPPER_SOURCE = githubGitProvider.cli!.wrapperSource(GIT_HELPER);

/** System gitconfig for github.com alone (tests that read the file directly). */
export const GIT_SYSTEM_CONFIG_SOURCE = assembleGitSandbox([
  { provider: githubGitProvider, token: "unused" },
]).systemFiles.find((f) => f.path === GIT_SYSTEM_CONFIG)!.content;
