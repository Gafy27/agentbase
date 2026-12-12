// Firecrawl as a connector definition (P12.1 D9): a sealed key, and the versioned API's scrape, crawl, map, search, extract and batch routes.

import { z } from "zod";
import { defineConnector } from "../../gateway/definition.ts";
import { FirecrawlOptions, firecrawlHooks } from "./hooks.ts";

const OPERATIONS = ["scrape", "crawl", "map", "search", "extract", "batch/scrape"];
const VERSIONS = ["v1", "v2"];

export default defineConnector({
  name: "firecrawl",
  host: "AGENTBASE_FIRECRAWL_URL",
  upstreams: { api: "AGENTBASE_FIRECRAWL_UPSTREAM" },
  routes: VERSIONS.flatMap((version) => OPERATIONS.flatMap((op) => [
    { methods: "*" as const, path: `/${version}/${op}`, upstream: "api", operation: op, auth: "bearer" as const },
    { methods: "*" as const, path: `/${version}/${op}/*rest`, upstream: "api", operation: op, auth: "bearer" as const },
  ])),
  credential: "sealed",
  refusal: { body: { success: false, error: "{message}" }, types: {} },
  messages: { missing: "the Firecrawl connection is missing or broken", unreachable: "firecrawl could not be reached" },
  env: {
    AGENTBASE_FIRECRAWL_URL: { schema: z.url().optional(), roles: ["api", "worker", "proxy"] },
    AGENTBASE_FIRECRAWL_UPSTREAM: { schema: z.url().default("https://api.firecrawl.dev"), roles: ["proxy"] },
  },
  connect: "secret",
  options: FirecrawlOptions,
  defaults: {},
  unit: "key",
  hooks: firecrawlHooks,
});
