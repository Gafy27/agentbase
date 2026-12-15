// GitHub's hooks (docs/tokens-on-demand.md): the sandbox's git settings, and the cache file that carries the token to the helpers. The token
// is the connection's key, opened by the planner for this sandbox only; it is never in the environment and never goes through the gateway.

import { z } from "zod";
import type { Hooks, SandboxFile } from "../../gateway/definition.ts";
import { CACHE_FILE, GH_WRAPPER, GH_WRAPPER_SOURCE, GIT_HELPER, GIT_HELPER_SOURCE, GIT_SYSTEM_CONFIG, GIT_SYSTEM_CONFIG_SOURCE } from "./sandbox-files.ts";

/** A personal token covers what it was granted when it was made, so there are no options to choose. */
export const GitHubOptions = z.strictObject({});

export function githubHooks(): Hooks {
  return {
    options: (raw) => GitHubOptions.parse(raw),
    covers: () => ({ scope: {} }),

    /** The environment: git's helper settings. No token is in it. */
    sandbox: () => ({
      // git's helpers: the reset (an empty value) drops any helper the image's git config names, such as `store`, so the only one left is ours.
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.https://github.com.helper", GIT_CONFIG_VALUE_1: GIT_HELPER,
      GIT_CONFIG_KEY_2: "credential.https://github.com.useHttpPath", GIT_CONFIG_VALUE_2: "true",
      GIT_TERMINAL_PROMPT: "0",
    }),

    /** The git helper and the cache file that holds the token (owner-only). Nothing here needs PATH: git uses the helper by absolute path. */
    sandboxFiles: ({ key }) => {
      if (key === undefined) throw new Error("github: the connection's token was not opened");
      const files: SandboxFile[] = [
        { path: GIT_HELPER, content: GIT_HELPER_SOURCE, mode: "755" },
        { path: CACHE_FILE, content: JSON.stringify({ token: key }), mode: "600" },
      ];
      return { files, path: [] };
    },

    /** git's system config and gh's wrapper, in the system's own places, so every shell gets them (placed as root by the launch). */
    systemFiles: ({ key }) => {
      if (key === undefined) throw new Error("github: the connection's token was not opened");
      return [
        { path: GIT_SYSTEM_CONFIG, content: GIT_SYSTEM_CONFIG_SOURCE, mode: "644" },
        { path: GH_WRAPPER, content: GH_WRAPPER_SOURCE, mode: "755" },
      ];
    },
  };
}
