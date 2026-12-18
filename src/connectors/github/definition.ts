// GitHub as a connector, given to the sandbox for git and gh. Either a sign-in through a GitHub App (GitHub's device flow, no key pasted:
// a user token of eight hours that the server renews, src/connectors/github/sign-in.ts), or a pasted personal access token, sealed.
// Optional base_url for GitHub Enterprise Server.

import { defineConnector } from "../definition.ts";
import { githubHooks, GitHubOptions } from "./hooks.ts";

export default defineConnector({
  name: "github",
  env: {},
  connect: "secret",
  signIn: "github-app",
  fields: [
    { name: "base_url", label: "GitHub Enterprise Server URL (default https://github.com)", secret: false },
  ],
  options: GitHubOptions,
  defaults: {},
  unit: "key",
  secretPatterns: [{ kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ }],
  hooks: githubHooks,
});
