// InstaBox's settings, each with its default. The desktop (config.ts, `instabox`, which adds its own probe directory) and the Worker
// (cloud/src/instabox.ts) parse this one schema, so a default is written once. It imports nothing but zod, so the Worker can load it.
import { z } from "zod";

export const InstaboxSettings = z.object({
  /** The InstaBox template a base snapshot is built on. It must provide Node 22 and apt. */
  template: z.string().min(1).default("universal"),
});
export type InstaboxSettings = z.infer<typeof InstaboxSettings>;
