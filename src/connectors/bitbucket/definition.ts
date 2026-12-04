// Bitbucket as a connector definition: git over HTTPS and the REST API (2.0), with a key the person gives (a repository or workspace
// access token). A push may only update branches under the agent prefix, and REST writes are limited to pull requests (./rules.ts).

import { z } from "zod";
import { defineConnector, type Check } from "../../gateway/definition.ts";
import { pushAllowed, pushCommands, COMMAND_LIMIT, rejectionReport } from "../git/protocol.ts";
import { BitbucketOptions, bitbucketHooks } from "./hooks.ts";
import { restWriteAllowed } from "./rules.ts";

const GIT = "/:workspace/:repo(.git)?";
const GIT_AUTH = { basic: "x-token-auth" };
const TOKEN_AUTH = "bearer" as const;

/** A push may update only the agent's branches (L7). The body is read to the end of its command list before anything is sent. */
const push: Check = {
  limit: COMMAND_LIMIT,
  refuse: (env) => `pushes are allowed only to branches under ${String(env.AGENTBASE_BITBUCKET_BRANCH_PREFIX)}`,
  verdict: ({ head, ended, env }) => {
    const parsed = pushCommands(head);
    if (parsed === "incomplete") return ended ? "refuse" : "more";
    if (parsed === "invalid") return "refuse";
    return pushAllowed(parsed.commands, String(env.AGENTBASE_BITBUCKET_BRANCH_PREFIX)) ? "ok" : "refuse";
  },
  answer: ({ head, message }) => {
    const parsed = pushCommands(head);
    if (parsed === "incomplete" || parsed === "invalid") return undefined;
    return { type: "application/x-git-receive-pack-result", body: rejectionReport(parsed.commands, parsed.caps, message) };
  },
};

/** Writes are checked on the method and path alone; the body is never read. */
const restWrite: Check = {
  limit: 0,
  refuse: () => "this Bitbucket write is not allowed: agents may open, update and comment on pull requests",
  verdict: ({ method, path }) => (restWriteAllowed(method, path) ? "ok" : "refuse"),
};

/** REST routes for one set of methods: a repository's route names it for the usage row, and the catch-all takes the rest. */
const rest = (methods: "*" | ["GET", "HEAD"], operation: string, check?: Check) => {
  const base = { methods, upstream: "api", operation, auth: TOKEN_AUTH, check } as const;
  return [
    { ...base, path: "/2.0/repositories/:workspace/:repo", resource: "{workspace}/{repo}" },
    { ...base, path: "/2.0/repositories/:workspace/:repo/*rest", resource: "{workspace}/{repo}" },
    { ...base, path: "/2.0/*rest" },
  ];
};

export default defineConnector({
  name: "bitbucket",
  host: "AGENTBASE_BITBUCKET_URL",
  upstreams: { web: "AGENTBASE_BITBUCKET_UPSTREAM", api: "AGENTBASE_BITBUCKET_API_UPSTREAM" },
  routes: [
    { methods: ["GET"], path: `${GIT}/info/refs`, query: { service: "git-upload-pack" }, upstream: "web", operation: "fetch", resource: "{workspace}/{repo}", auth: GIT_AUTH },
    { methods: ["GET"], path: `${GIT}/info/refs`, query: { service: "git-receive-pack" }, upstream: "web", operation: "push", resource: "{workspace}/{repo}", auth: GIT_AUTH },
    { methods: ["POST"], path: `${GIT}/git-upload-pack`, upstream: "web", operation: "fetch", resource: "{workspace}/{repo}", auth: GIT_AUTH },
    { methods: ["POST"], path: `${GIT}/git-receive-pack`, upstream: "web", operation: "push", resource: "{workspace}/{repo}", auth: GIT_AUTH, check: push },
    ...rest(["GET", "HEAD"], "api_read"),
    ...rest("*", "api_write", restWrite),
  ],
  credential: "sealed",
  rewrite: { headers: ["location", "link"], to: { api: "", web: "" } },
  refusal: { body: { type: "error", error: { message: "{message}" } }, types: {} },
  messages: { missing: "the Bitbucket connection is missing or broken", unreachable: "bitbucket could not be reached" },
  env: {
    AGENTBASE_BITBUCKET_URL: { schema: z.url().optional(), roles: ["worker", "proxy"] },
    AGENTBASE_BITBUCKET_UPSTREAM: { schema: z.url().default("https://bitbucket.org"), roles: ["proxy"] },
    AGENTBASE_BITBUCKET_API_UPSTREAM: { schema: z.url().default("https://api.bitbucket.org"), roles: ["proxy"] },
    /** The branches an agent may push to, as a name prefix ending in "/". Pushes anywhere else, main included, are refused. */
    AGENTBASE_BITBUCKET_BRANCH_PREFIX: { schema: z.string().regex(/^[^\s]+\/$/).default("agentbase/"), roles: ["proxy"] },
  },
  connect: "secret",
  options: BitbucketOptions,
  defaults: {},
  unit: "token",
  hooks: bitbucketHooks,
});
