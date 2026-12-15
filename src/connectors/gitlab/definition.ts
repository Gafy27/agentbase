// GitLab as a connector: a sealed access token (personal, project, group, or OAuth), given to the sandbox like GitHub.
// Optional base_url for a self-managed instance; default https://gitlab.com. Nothing goes through the gateway today.

import { defineConnector } from "../../gateway/definition.ts";
import { GitLabOptions, gitlabHooks } from "./hooks.ts";

export default defineConnector({
  name: "gitlab",
  upstreams: {},
  routes: [],
  credential: "direct",
  refusal: { body: { message: "{message}" }, types: {} },
  messages: { missing: "the GitLab connection is missing or broken", unreachable: "gitlab could not be reached" },
  env: {},
  connect: "secret",
  fields: [
    { name: "base_url", label: "GitLab base URL (default https://gitlab.com)", secret: false },
  ],
  options: GitLabOptions,
  defaults: {},
  unit: "key",
  secretPatterns: [
    { kind: "GitLab token", re: /\b(?:glpat-[A-Za-z0-9_-]{20,}|gloas-[A-Za-z0-9_-]{20,}|gldt-[A-Za-z0-9_-]{20,}|glptt-[A-Za-z0-9_-]{20,})\b/ },
  ],
  hooks: gitlabHooks,
});
