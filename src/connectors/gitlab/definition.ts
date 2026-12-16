// GitLab as a connector: a sealed access token (personal, project, group, or OAuth), given to the sandbox for git. Optional base_url for a
// self-managed instance; default https://gitlab.com. Tool access to GitLab is Composio's, not this connector's.

import { defineConnector } from "../definition.ts";
import { GitLabOptions, gitlabHooks } from "./hooks.ts";

export default defineConnector({
  name: "gitlab",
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
