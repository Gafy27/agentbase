// Agent37's settings, each with its default. Both the desktop (config.ts, `agent37`) and the Worker (cloud/src/agent37.ts) parse this one
// schema, so a default is written once. It imports nothing but zod, so the Worker can load it.
import { z } from "zod";

export const Agent37Settings = z.object({
  api: z.url().default("https://api.agent37.com/v1"),
  exec: z.url().default("https://sandbox.agent37.app/v1"),
  /** The template a base snapshot is built on. It must provide apt and a shell. */
  template: z.string().min(1).default("agent37-base"),
  /** The instance type. eu and ap-south serve only the vm and performance types. */
  type: z.enum(["default", "performance", "vm", "burstable"]).default("default"),
  region: z.enum(["us", "eu", "ap-south"]).default("us"),
  /** Sends of a request after the first, while Agent37 answers that it can be sent again (no capacity, a waking instance). */
  retries: z.number().int().min(0).default(3),
});
export type Agent37Settings = z.infer<typeof Agent37Settings>;
