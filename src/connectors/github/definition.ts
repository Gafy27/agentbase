// GitHub as a connector definition (docs/connectors.md). A personal access token is the connection: the person pastes it once, it is
// sealed like any other key, and the sandbox gets it as its cache file. Git and gh talk to GitHub directly; nothing goes through the gateway.

import { defineConnector } from "../../gateway/definition.ts";
import { githubHooks, GitHubOptions } from "./hooks.ts";

export default defineConnector({
  name: "github",
  upstreams: {},
  routes: [],
  credential: "direct",
  refusal: { body: { message: "{message}" }, types: {} },
  messages: { missing: "the GitHub connection is missing or broken", unreachable: "github could not be reached" },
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
