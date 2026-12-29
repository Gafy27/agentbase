// Freestyle: resizes a running VM to any size up to the Pro plan's per-VM maximum (32 vCPU, 64 GiB).

import { Freestyle } from "freestyle";
import type { SandboxProvider } from "../sandbox.ts";
import { SANDBOX_SIZES } from "../sizes.ts";
import { freestyleDriver } from "./driver.ts";

export const freestyle: SandboxProvider = {
  name: "freestyle",
  supervisor: "process",
  limits: { sizes: SANDBOX_SIZES.freestyle, defaults: { cpu: null, memory_gib: null }, timeout: { min: 1, max: null } },
  driver: freestyleDriver,
  check: (apiKey) => new Freestyle({ apiKey }).vms.list({ limit: 1 }),
};
