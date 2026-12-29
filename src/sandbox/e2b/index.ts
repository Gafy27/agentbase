// E2B: a template build fixes the CPU and memory, so a record's size is one of two pairs.

import { Sandbox } from "e2b";
import type { SandboxProvider } from "../sandbox.ts";
import { SANDBOX_SIZES } from "../sizes.ts";
import { e2bDriver } from "./driver.ts";

export const e2b: SandboxProvider = {
  name: "e2b",
  supervisor: "process",
  limits: { sizes: SANDBOX_SIZES.e2b, defaults: { cpu: null, memory_gib: null }, timeout: { min: 1, max: 1440 } },
  driver: e2bDriver,
  check: (apiKey) => Sandbox.list({ apiKey }).nextItems(),
};
