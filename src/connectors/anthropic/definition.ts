// The model provider as a connector definition (P10.1 D1, D5, D10). It is not a tool: an agent file cannot name it, and its usage is
// metered as model usage. Its two paths are the Messages path and the token-count path.

import { z } from "zod";
import { defineConnector } from "../../gateway/definition.ts";
import { anthropicHooks } from "./hooks.ts";

export default defineConnector({
  name: "anthropic",
  host: "AGENTBASE_MODEL_PROXY_URL",
  upstreams: { api: "AGENTBASE_ANTHROPIC_UPSTREAM" },
  routes: [
    { methods: ["POST"], path: "/v1/messages", upstream: "api", operation: "messages", auth: "bearer" },
    { methods: ["POST"], path: "/v1/messages/count_tokens", upstream: "api", operation: "count_tokens", auth: "bearer" },
  ],
  credential: "minted",
  refusal: {
    body: { type: "error", error: { type: "{type}", message: "{message}" } },
    types: {
      "400": "invalid_request_error", "401": "authentication_error", "403": "permission_error", "404": "not_found_error",
      "429": "rate_limit_error", "502": "api_error",
    },
  },
  messages: { missing: "the subscription is missing or expired, and the org has no key", unreachable: "the model provider could not be reached" },
  env: {
    /** P10.1 D1: the address sandboxes send model requests to. */
    AGENTBASE_MODEL_PROXY_URL: { schema: z.url(), roles: ["worker", "proxy"] },
    AGENTBASE_ANTHROPIC_UPSTREAM: { schema: z.url().default("https://api.anthropic.com"), roles: ["proxy"] },
  },
  meter: "model",
  connect: "none",
  hooks: anthropicHooks,
});
