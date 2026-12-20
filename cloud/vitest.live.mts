// Runs the live provider tests (test/live) in Node, against a deployed Worker. Not part of `npm test`; see test/live/provider.test.ts.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/live/**/*.test.ts"],
    environment: "node",
    testTimeout: 300_000,
  },
});
