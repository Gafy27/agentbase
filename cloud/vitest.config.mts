import { readFileSync } from "node:fs";
import { configDefaults } from "vitest/config";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// Test-only settings. The vault key is the fixture key, which test/fixture.json sealed with the Node vault. None of these
// values is real: the WorkOS calls are mocked (see test/auth.test.ts).
const fixture = JSON.parse(readFileSync("./test/fixture.json", "utf8")) as { key64: string };

export default defineWorkersConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The live provider tests run in Node against a deployed Worker (npm run test:live), never here.
    exclude: [...configDefaults.exclude, "test/live/**"],
    poolOptions: {
      workers: {
        // One workerd process for every test file. By default each file gets its own, and on a small VM with little free
        // memory those processes starve each other: tests run past their timeout, and the isolated-storage pop then fails.
        // Isolated storage stays on, so each test still starts from empty storage.
        singleWorker: true,
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            WORKOS_CLIENT_ID: "client_test",
            WORKOS_API_KEY: "sk_test_not_a_key",
            PUBLIC_URL: "http://localhost:8787",
            VAULT_KEYS: JSON.stringify({ "test-1": fixture.key64, "test-0": fixture.key64 }),
            VAULT_KEY_ID: "test-1",
            ENVIRONMENT: "development",
            GITHUB_APP_CLIENT_ID: "Iv1.testclient",
            // Test-only: a pump tick never fires by itself. The turn tests run each tick with runDurableObjectAlarm.
            PUMP_SECONDS: "3600",
            // Likewise the idle check: its pass runs when a test runs it, never on a timer.
            IDLE_CHECK_SECONDS: "3600",
          },
        },
      },
    },
  },
});
