import { readFileSync } from "node:fs";
import { configDefaults } from "vitest/config";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// Test-only settings. The vault key is the fixture key, which test/fixture.json sealed with the Node vault. None of these
// values is real: the owner's password is the test password in test/owner.ts, and its hash is below.
const fixture = JSON.parse(readFileSync("./test/fixture.json", "utf8")) as { key64: string };

export default defineWorkersConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The live provider tests run in Node against a deployed Worker (npm run test:live), never here.
    exclude: [...configDefaults.exclude, "test/live/**"],
    poolOptions: {
      workers: {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // The pool does not read wrangler.jsonc's ratelimits, so the same limits are set here. Keep these equal to wrangler.jsonc.
          ratelimits: {
            AUTH_RATE_LIMITER: { simple: { limit: 30, period: 60 } },
            API_RATE_LIMITER: { simple: { limit: 120, period: 60 } },
          },
          bindings: {
            OWNER_PASSWORD_HASH: "pbkdf2-sha256$100000$MDEyMzQ1Njc4OWFiY2RlZg$CPgsoABeFdQNAd2_FicmYXopnEoZ5kfGqFWD2Zxfk3I",
            PUBLIC_URL: "http://localhost:8787",
            VAULT_KEYS: JSON.stringify({ "test-1": fixture.key64, "test-0": fixture.key64 }),
            VAULT_KEY_ID: "test-1",
            ENVIRONMENT: "development",
            GITHUB_APP_CLIENT_ID: "Iv1.testclient",
            OPERATOR_KEY: "operator-test-key-0123456789abcdef",
            // Test-only: a pump tick never fires by itself. The turn tests run each tick with runDurableObjectAlarm.
            PUMP_SECONDS: "3600",
          },
        },
      },
    },
  },
});
