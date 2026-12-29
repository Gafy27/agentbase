// Vercel Sandbox (https://vercel.com/docs/sandbox): Linux microVMs in a Vercel project, sized by vCPU with 2 GB of memory each. The plan
// caps the size (Hobby 4 vCPUs, Pro 8, Enterprise 32) and a session's length (vercel.sessionMinutes); Vercel checks both when a sandbox is
// made. The key is a team, a project and an access token (key.ts).

import { Sandbox } from "@vercel/sandbox";
import type { SandboxProvider } from "../sandbox.ts";
import { SANDBOX_SIZES, VERCEL_SIZES } from "../sizes.ts";
import { vercelDriver } from "./driver.ts";
import { parseVercelKey, VERCEL_KEY_FIELDS } from "./key.ts";

export { VERCEL_SIZES };

export const vercel: SandboxProvider = {
  name: "vercel",
  supervisor: "process",
  limits: {
    sizes: SANDBOX_SIZES.vercel,
    defaults: { cpu: null, memory_gib: null },
    timeout: { min: 1, max: null },
  },
  keyFields: VERCEL_KEY_FIELDS,
  driver: vercelDriver,
  // One listing proves the token reaches the team's project.
  check: async (apiKey) => Sandbox.list({ ...parseVercelKey(apiKey), limit: 1 }),
};
