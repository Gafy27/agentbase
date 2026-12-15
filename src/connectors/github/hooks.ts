// GitHub's hooks (docs/tokens-on-demand.md): options and coverage. Sandbox files come from the git provider registry at launch;
// these hooks still expose single-provider assembly so connector tests can call them directly.

import { z } from "zod";
import type { Hooks } from "../../gateway/definition.ts";
import { githubGitProvider } from "../git/github.ts";
import { assembleGitSandbox } from "../git/sandbox.ts";

/** A personal token covers what it was granted when it was made, so there are no options to choose. */
export const GitHubOptions = z.strictObject({});

export function githubHooks(): Hooks {
  return {
    options: (raw) => GitHubOptions.parse(raw),
    covers: () => ({ scope: {} }),

    sandbox: () => {
      const assembled = assembleGitSandbox([{ provider: githubGitProvider, token: "" }]);
      return assembled.env;
    },

    sandboxFiles: ({ key }) => {
      if (key === undefined) throw new Error("github: the connection's token was not opened");
      const assembled = assembleGitSandbox([{ provider: githubGitProvider, token: key }]);
      return { files: assembled.files, path: assembled.path };
    },

    systemFiles: ({ key }) => {
      if (key === undefined) throw new Error("github: the connection's token was not opened");
      return assembleGitSandbox([{ provider: githubGitProvider, token: key }]).systemFiles;
    },
  };
}
