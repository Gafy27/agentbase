// GitLab's hooks: options, coverage, and directStore for an optional base_url. Sandbox assembly is shared via the git registry at launch.

import { z } from "zod";
import type { Hooks } from "../../gateway/definition.ts";
import { gitlabGitProvider } from "../git/gitlab.ts";
import { assembleGitSandbox } from "../git/sandbox.ts";

export const GitLabOptions = z.strictObject({});

export function gitlabHooks(): Hooks {
  return {
    options: (raw) => GitLabOptions.parse(raw),
    covers: () => ({ scope: {} }),
    directStore: (input) => gitlabGitProvider.store!(input),

    sandbox: ({ connection }) => {
      const assembled = assembleGitSandbox([{ provider: gitlabGitProvider, token: "", details: connection.details }]);
      return assembled.env;
    },

    sandboxFiles: ({ key, connection }) => {
      if (key === undefined) throw new Error("gitlab: the connection's token was not opened");
      const assembled = assembleGitSandbox([{ provider: gitlabGitProvider, token: key, details: connection.details }]);
      return { files: assembled.files, path: assembled.path };
    },

    systemFiles: ({ key, connection }) => {
      if (key === undefined) throw new Error("gitlab: the connection's token was not opened");
      return assembleGitSandbox([{ provider: gitlabGitProvider, token: key, details: connection.details }]).systemFiles;
    },
  };
}
