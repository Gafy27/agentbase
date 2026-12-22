// Bitbucket as a connector: an API key, given to the sandbox directly. Bitbucket Cloud by default; a connect may name a Data Center base URL
// and username. The planner opens the sealed key and the sandbox hook puts it in the sandbox environment.

import { z } from "zod";
import { defineConnector } from "../definition.ts";
import { BITBUCKET_FIELDS } from "../fields.ts";
import { BitbucketOptions, bitbucketHooks } from "./hooks.ts";

export default defineConnector({
  name: "bitbucket",
  env: {
    AGENTBASE_BITBUCKET_API: { schema: z.url() },
  },
  connect: "secret",
  fields: BITBUCKET_FIELDS,
  options: BitbucketOptions,
  defaults: {},
  unit: "key",
  hooks: bitbucketHooks,
});
