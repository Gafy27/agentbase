// GitHub as a connector definition (P12.1 D2, D7, D13; P15.2 D2-D10). Its data is here: hosts, routes, env, refusals and options. Its
// few functions are in hooks.ts. Git's smart HTTP paths go to the web upstream; REST sits under /api/v3 and GraphQL under /api/graphql.

import { z } from "zod";
import { defineConnector, type Check } from "../../gateway/definition.ts";
import { COMMAND_LIMIT, GRAPHQL_LIMIT, graphqlAllowed, pushAllowed, pushCommands, rejectionReport, restWriteAllowed } from "./rules.ts";
import { githubHooks, GitHubOptions } from "./hooks.ts";

const GIT = "/:owner/:repo(.git)?";
const TOKEN_AUTH = "bearer" as const;
const GIT_AUTH = { basic: "x-access-token" };

/** A push may update only the agent's branches (L7). The body is read to the end of its command list before anything is sent. */
const push: Check = {
  limit: COMMAND_LIMIT,
  refuse: (env) => `pushes are allowed only to branches under ${String(env.AGENTBASE_GITHUB_BRANCH_PREFIX)}`,
  verdict: ({ head, ended, env }) => {
    const parsed = pushCommands(head);
    if (parsed === "incomplete") return ended ? "refuse" : "more";
    if (parsed === "invalid") return "refuse";
    return pushAllowed(parsed.commands, String(env.AGENTBASE_GITHUB_BRANCH_PREFIX)) ? "ok" : "refuse";
  },
  // git shows the reason only in a report that names each refused ref, so the refusal goes out as that report, not as an HTTP error.
  answer: ({ head, message }) => {
    const parsed = pushCommands(head);
    if (parsed === "incomplete" || parsed === "invalid") return undefined;
    return { type: "application/x-git-receive-pack-result", body: rejectionReport(parsed.commands, parsed.caps, message) };
  },
};

const graphql: Check = {
  limit: GRAPHQL_LIMIT,
  refuse: () => "this GitHub GraphQL request is not allowed",
  verdict: ({ head, ended }) => (ended ? (graphqlAllowed(head.toString("utf8")) ? "ok" : "refuse") : "more"),
};

/** Writes are checked on the method and path alone; the body is never read. */
const restWrite: Check = {
  limit: 0,
  refuse: () => "this GitHub write is not allowed: agents may open, update and comment on pull requests",
  verdict: ({ method, path }) => (restWriteAllowed(method, path.slice("/api/v3".length)) ? "ok" : "refuse"),
};

/** REST routes for one set of methods: a repository's route names it for the usage row, and the catch-all takes the rest. */
const rest = (methods: "*" | ["GET", "HEAD"], operation: string, check?: Check) => {
  const base = { methods, upstream: "api", strip: "/api/v3", operation, auth: TOKEN_AUTH, check } as const;
  return [
    { ...base, path: "/api/v3/repos/:owner/:repo", resource: "{owner}/{repo}" },
    { ...base, path: "/api/v3/repos/:owner/:repo/*rest", resource: "{owner}/{repo}" },
    { ...base, path: "/api/v3/*rest" },
  ];
};

/** D6: the App's own paths and the installation-token paths are never proxied. */
const APP_PATHS = ["/api/v3/app", "/api/v3/applications", "/api/v3/installation/token"];

export default defineConnector({
  name: "github",
  host: "AGENTBASE_GITHUB_URL",
  upstreams: { web: "AGENTBASE_GITHUB_UPSTREAM", api: "AGENTBASE_GITHUB_API_UPSTREAM" },
  deny: APP_PATHS.flatMap((p) => [p, `${p}/*rest`]),
  routes: [
    { methods: ["GET"], path: `${GIT}/info/refs`, query: { service: "git-upload-pack" }, upstream: "web", operation: "fetch", resource: "{owner}/{repo}", auth: GIT_AUTH },
    { methods: ["GET"], path: `${GIT}/info/refs`, query: { service: "git-receive-pack" }, upstream: "web", operation: "push", resource: "{owner}/{repo}", auth: GIT_AUTH },
    { methods: ["POST"], path: `${GIT}/git-upload-pack`, upstream: "web", operation: "fetch", resource: "{owner}/{repo}", auth: GIT_AUTH },
    { methods: ["POST"], path: `${GIT}/git-receive-pack`, upstream: "web", operation: "push", resource: "{owner}/{repo}", auth: GIT_AUTH, check: push },
    { methods: ["POST"], path: "/api/graphql", strip: "/api", upstream: "api", operation: "graphql", auth: TOKEN_AUTH, check: graphql },
    ...rest(["GET", "HEAD"], "api_read"),
    ...rest("*", "api_write", restWrite),
  ],
  credential: "minted",
  rewrite: { headers: ["location", "link"], to: { api: "/api/v3", web: "" } },
  refusal: { body: { message: "{message}" }, types: {} },
  messages: { missing: "the GitHub connection is missing or broken", unreachable: "github could not be reached" },
  env: {
    AGENTBASE_GITHUB_URL: { schema: z.url().optional(), roles: ["api", "worker", "proxy"] },
    AGENTBASE_GITHUB_UPSTREAM: { schema: z.url().default("https://github.com"), roles: ["api", "worker", "proxy"] },
    AGENTBASE_GITHUB_API_UPSTREAM: { schema: z.url().default("https://api.github.com"), roles: ["api", "proxy"] },
    /** The branches an agent may push to, as a name prefix ending in "/". Pushes anywhere else, main included, are refused. */
    AGENTBASE_GITHUB_BRANCH_PREFIX: { schema: z.string().regex(/^[^\s]+\/$/).default("agentbase/"), roles: ["proxy"] },
    /** The agentbase GitHub App (D5, D6). Each process picks the keys it needs; only the proxy picks the private key. */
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
