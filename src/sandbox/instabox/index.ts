// InstaBox (P3.1, P6.1): the public API fixes the size (4 vCPU, 8 GiB) and the pairs a record may name are read as a 2:1 ratio.

import { Sandbox } from "@insforge/instabox-sdk";
import type { SandboxProvider } from "../sandbox.ts";
import { instaboxDriver } from "./driver.ts";
import { instaboxProvider } from "./local.ts";

export const instabox: SandboxProvider = {
  name: "instabox",
  supervisor: "systemd",
  limits: { sizes: { pairs: [[2, 4], [4, 8], [8, 16]] }, defaults: { cpu: 4, memory_gib: 8 }, timeout: { min: 5, max: 30 } },
  driver: instaboxDriver,
  check: (apiKey) => Sandbox.list({ apiKey }),
  local: (apiKey, cfg) => instaboxProvider(apiKey, cfg),
};
