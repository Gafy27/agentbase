// Bitbucket as a connector: an API key, given to the sandbox directly. Bitbucket Cloud by default; a connect may name a Data Center base URL
// and username. The planner opens the sealed key and the sandbox hook puts it in the sandbox environment.

import { z } from "zod";
import { defineConnector } from "../definition.ts";
import { BitbucketOptions, bitbucketHooks } from "./hooks.ts";

export default defineConnector({
  name: "bitbucket",
  env: {
    AGENTBASE_BITBUCKET_API: { schema: z.url() },
  },
  connect: "secret",
  fields: [
    { name: "base_url", label: "Bitbucket Data Center URL (default https://bitbucket.org)", secret: false },
    { name: "username", label: "Username the token belongs to (Data Center; default x-token-auth)", secret: false },
  ],
  options: BitbucketOptions,
  defaults: {},
  unit: "key",
  hooks: bitbucketHooks,
});
