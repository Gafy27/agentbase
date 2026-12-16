// GitHub as a connector: a personal access token, sealed and given to the sandbox for git and gh. Optional base_url for GitHub Enterprise
// Server. The token is a long-lived credential in the sandbox; it stays until a GitHub App replaces it (the person's decision, for now).

import { defineConnector } from "../definition.ts";
import { githubHooks, GitHubOptions } from "./hooks.ts";

export default defineConnector({
  name: "github",
  env: {},
  connect: "secret",
  fields: [
    { name: "base_url", label: "GitHub Enterprise Server URL (default https://github.com)", secret: false },
  ],
  options: GitHubOptions,
  defaults: {},
  unit: "key",
  secretPatterns: [{ kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ }],
  hooks: githubHooks,
});
