// GitHub as a connector definition (docs/tokens-on-demand.md). Git and gh talk to GitHub directly, so the connector has no proxied route. Its one
// path is the token endpoint on the gateway: a sandbox asks for a token there when it needs one, and the gateway answers from its hook.

import { z } from "zod";
import { defineConnector } from "../../gateway/definition.ts";
import { githubHooks, GitHubOptions } from "./hooks.ts";
import { TOKEN_PATH } from "./sandbox-files.ts";

export default defineConnector({
  name: "github",
  host: "AGENTBASE_GITHUB_URL",
  upstreams: { api: "AGENTBASE_GITHUB_API_UPSTREAM" },
  deny: [],
  routes: [],
  credential: "none",
  internal: TOKEN_PATH,
  refusal: { body: { message: "{message}" }, types: {} },
  messages: { missing: "the GitHub connection is missing or broken", unreachable: "github could not be reached" },
  env: {
    AGENTBASE_GITHUB_URL: { schema: z.url().optional(), roles: ["api", "worker", "proxy"] },
    // The device flow's web address. The gateway never proxies to it.
    AGENTBASE_GITHUB_UPSTREAM: { schema: z.url(), roles: ["api"] },
    AGENTBASE_GITHUB_API_UPSTREAM: { schema: z.url(), roles: ["api", "proxy"] },
    /** The App's id and private key. Only the gateway (proxy role) reads the key: it is the only process that signs a token request. */
    AGENTBASE_GITHUB_APP_ID: { schema: z.string().min(1), roles: ["api", "proxy"], needed: true },
    AGENTBASE_GITHUB_APP_KEY: {
      schema: z.string().min(1).transform((pem) => pem.replaceAll("\\n", "\n")), roles: ["proxy"], needed: true,
    },
    AGENTBASE_GITHUB_APP_SLUG: { schema: z.string().min(1), roles: ["api", "worker"], needed: true },
    AGENTBASE_GITHUB_BOT_ID: { schema: z.coerce.number().int().positive(), roles: ["worker"], needed: true },
    AGENTBASE_GITHUB_CLIENT_ID: { schema: z.string().min(1), roles: ["api"], needed: true },
  },
  connect: "device",
  options: GitHubOptions,
  defaults: { repositories: "*" },
  unit: "installation",
  secretPatterns: [{ kind: "GitHub token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ }],
  hooks: githubHooks,
});
