// Boat (https://boat.dev): Ubuntu VMs with systemd, in four machine types. large and xlarge need a paid Boat plan, which Boat checks when a
// sandbox is made. Not pairable: no local runner.

import { BoatApi, Configuration } from "@boatdev/sdk";
import { Config } from "../../config.ts";
import type { SandboxProvider } from "../sandbox.ts";
import { boatDriver } from "./driver.ts";
import { BOAT_TYPES } from "./sizes.ts";

export const boat: SandboxProvider = {
  name: "boat",
  supervisor: "systemd",
  limits: {
    sizes: { pairs: BOAT_TYPES.map((t) => [t.cpu, t.memory_gib] as const) },
    defaults: { cpu: null, memory_gib: null },
    timeout: { min: 1, max: null },
  },
  driver: boatDriver,
  // The key check has no config of its own (P8.1 D4), so it reaches Boat at the schema's default endpoint.
  check: (apiKey) => new BoatApi(new Configuration({ basePath: Config.parse({}).boat.api, accessToken: apiKey })).sandboxes({ limit: 1 }),
};
