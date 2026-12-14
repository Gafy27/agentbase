// Bitbucket as a connector definition: an API key, given to the sandbox directly. There are no proxied routes and no gateway address;
// the planner opens the sealed key and the sandbox hook puts it in the sandbox's environment.

import { z } from "zod";
import { defineConnector } from "../../gateway/definition.ts";
import { BitbucketOptions, bitbucketHooks } from "./hooks.ts";

export default defineConnector({
  name: "bitbucket",
  upstreams: {},
  routes: [],
  credential: "direct",
  refusal: { body: { message: "{message}" }, types: {} },
  messages: { missing: "the Bitbucket connection is missing or broken", unreachable: "bitbucket could not be reached" },
  env: {
    AGENTBASE_BITBUCKET_API: { schema: z.url(), roles: ["api"] },
  },
  connect: "secret",
  options: BitbucketOptions,
  defaults: {},
  unit: "key",
  hooks: bitbucketHooks,
});
