// Vercel Sandbox (https://vercel.com/docs/sandbox): Linux microVMs in a Vercel project, sized by vCPU with 2 GB of memory each. The plan
// caps the size (Hobby 4 vCPUs, Pro 8, Enterprise 32) and a session's length (vercel.sessionMinutes); Vercel checks both when a sandbox is
// made. The key is a team, a project and an access token (key.ts). Not pairable: no local runner.

import { Sandbox } from "@vercel/sandbox";
import type { SandboxProvider } from "../sandbox.ts";
import { vercelDriver } from "./driver.ts";
import { parseVercelKey, VERCEL_KEY_FIELDS } from "./key.ts";

/** Vercel's sizes: 1 vCPU, or an even count up to 32, each with 2 GB of memory. */
export const VERCEL_SIZES: readonly (readonly [number, number])[] = [1, ...Array.from({ length: 16 }, (_, i) => 2 * (i + 1))].map((cpu) => [cpu, 2 * cpu] as const);

export const vercel: SandboxProvider = {
  name: "vercel",
  supervisor: "process",
  limits: {
    sizes: { pairs: VERCEL_SIZES },
    defaults: { cpu: null, memory_gib: null },
    timeout: { min: 1, max: null },
  },
  keyFields: VERCEL_KEY_FIELDS,
  driver: vercelDriver,
  // One listing proves the token reaches the team's project.
  check: async (apiKey) => Sandbox.list({ ...parseVercelKey(apiKey), limit: 1 }),
};
