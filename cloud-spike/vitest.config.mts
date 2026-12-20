import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

export default defineWorkersConfig({
  test: {
    include: ["test/**/*.test.ts"],
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.jsonc" },
        // The key from test/fixture.json, which the Node vault sealed the fixture value with.
        miniflare: { bindings: { SEAL_KEY: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=", API_TOKEN: "test-token" } },
      },
    },
  },
});
