// SandboxPlease, routing to InstaBox and billed by usage (driver.ts). The key is a SandboxPlease key (`sp-v1-…`), not an InstaBox one.

import type { SandboxProvider } from "../sandbox.ts";
import { sandboxPleaseDriver } from "./driver.ts";
import { spCall } from "./client.ts";

export const sandboxplease: SandboxProvider = {
  name: "sandboxplease",
  supervisor: "process",
  // The InstaBox sizes SandboxPlease offers (small, standard, large). The timeout is in minutes: up to a day.
  limits: { sizes: { pairs: [[1, 2], [2, 4], [8, 16]] }, defaults: { cpu: 2, memory_gib: 4 }, timeout: { min: 5, max: 1440 } },
  driver: sandboxPleaseDriver,
  // GET /v1/key: the key's balance and limits. Read-only, so a check costs nothing.
  check: (apiKey) => spCall(apiKey, "GET", "/v1/key", { timeoutMs: 15_000 }),
};
