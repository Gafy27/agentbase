// Daytona (P3.1): paired, but its local runner is not written yet, so it has no `local`.

import { Daytona } from "@daytonaio/sdk";
import type { SandboxProvider } from "../sandbox.ts";
import { daytonaDriver } from "./driver.ts";

export const daytona: SandboxProvider = {
  name: "daytona",
  supervisor: "process",
  limits: { sizes: { cpu: [1, 4], memory: [1, 8] }, defaults: { cpu: 1, memory_gib: 1 }, timeout: { min: 1, max: null } },
  driver: daytonaDriver,
  check: async (apiKey) => new Daytona({ apiKey }).list().next(),
};
