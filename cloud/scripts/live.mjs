// npm run test:live -- <provider>: the live test (test/live/provider.test.ts) for one provider, against the Worker in AGENTBASE_LIVE_URL.
import { spawnSync } from "node:child_process";

const provider = process.argv[2];
if (!provider) {
  console.error("usage: npm run test:live -- <provider>, for example e2b");
  process.exit(2);
}
const { status } = spawnSync("npx", ["vitest", "run", "-c", "vitest.live.mts"], {
  stdio: "inherit",
  env: { ...process.env, AGENTBASE_LIVE_PROVIDER: provider },
});
process.exit(status ?? 1);
