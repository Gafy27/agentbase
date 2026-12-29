// Agent37 (https://www.agent37.com): Linux sandboxes in four shapes, 2 vCPU with 4 GB and 4 vCPU with 8, 16 or 32 GB. A free workspace gets
// only the first; Agent37 refuses the others (403 tier_limit) until the account is topped up. Its base template's init is not documented, so a
// service runs as a process a loop restarts.

import { Config } from "../../config.ts";
import type { SandboxProvider } from "../sandbox.ts";
import { SANDBOX_SIZES } from "../sizes.ts";
import { agent37Client, agent37Options } from "./client.ts";
import { agent37Driver } from "./driver.ts";

export const agent37: SandboxProvider = {
  name: "agent37",
  supervisor: "process",
  limits: { sizes: SANDBOX_SIZES.agent37, defaults: { cpu: null, memory_gib: null }, timeout: { min: 1, max: null } },
  driver: agent37Driver,
  // The key check has no config of its own, so it reaches Agent37 at the schema's default endpoints.
  check: (apiKey) => {
    const cfg = Config.parse({});
    return agent37Client(cfg.agent37, apiKey, agent37Options(cfg)).list();
  },
};
