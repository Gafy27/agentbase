// boxd (https://boxd.sh): microVMs in size classes of 1 vCPU and 4 GiB per step, up to 8 and 32. Its default image's init is not documented,
// so a service runs as a process a loop restarts.

import { Boxd } from "@boxd-sh/sdk";
import { Config } from "../../config.ts";
import type { SandboxProvider } from "../sandbox.ts";
import { SANDBOX_SIZES } from "../sizes.ts";
import { boxdDriver } from "./driver.ts";

export const boxd: SandboxProvider = {
  name: "boxd",
  supervisor: "process",
  limits: { sizes: SANDBOX_SIZES.boxd, defaults: { cpu: null, memory_gib: null }, timeout: { min: 1, max: null } },
  driver: boxdDriver,
  // The key check has no config of its own, so it reaches boxd at the schema's default endpoint.
  check: async (apiKey) => {
    const client = new Boxd({ apiKey, baseURL: Config.parse({}).boxd.api });
    try {
      return await client.machines.list();
    } finally {
      await client.close();
    }
  },
};
