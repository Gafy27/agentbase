// boxd's settings, each with its default. The desktop (config.ts, `boxd`) and the Worker (cloud/src/boxd.ts) parse this one schema, so a
// default is written once. It imports nothing but zod, so the Worker can load it.
import { z } from "zod";

export const BoxdSettings = z.object({
  api: z.url().default("https://boxd.sh:9443"),
  /** The region a machine is made in. The account's own when unset. */
  region: z.string().min(1).optional(),
  /** The image a base snapshot is built on. boxd's own when unset. */
  image: z.string().min(1).optional(),
});
export type BoxdSettings = z.infer<typeof BoxdSettings>;
