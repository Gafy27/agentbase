// Freestyle's settings, each with its default. The desktop (config.ts, `freestyle`) and the Worker (cloud/src/freestyle.ts) parse this one
// schema, so a default is written once. It imports nothing but zod, so the Worker can load it.
import { z } from "zod";

export const FreestyleSettings = z.object({
  /** The VM user that system steps run as (the base snapshot's build, an ADE's install). */
  rootUser: z.string().min(1).default("root"),
});
export type FreestyleSettings = z.infer<typeof FreestyleSettings>;
