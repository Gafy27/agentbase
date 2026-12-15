// E2B (P3.1, Q4): a template build fixes the CPU and memory, so a record's size is one of two pairs.

import { Sandbox } from "e2b";
import type { SandboxProvider } from "../sandbox.ts";
import { e2bDriver } from "./driver.ts";
import { e2bProvider } from "./local.ts";
import { e2bSdk } from "./local-sdk.ts";

export const e2b: SandboxProvider = {
  name: "e2b",
  supervisor: "process",
  limits: { sizes: { pairs: [[2, 4], [4, 8]] }, defaults: { cpu: null, memory_gib: null }, timeout: { min: 1, max: 1440 } },
  driver: e2bDriver,
  check: (apiKey) => Sandbox.list({ apiKey }).nextItems(),
  local: (apiKey, cfg) => e2bProvider(e2bSdk(apiKey), cfg),
};
