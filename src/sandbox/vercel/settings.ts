// Vercel Sandbox's settings, each with its default. The desktop (config.ts, `vercel`) and the Worker (cloud/src/vercel.ts) parse this one
// schema, so a default is written once. It imports nothing but zod, so the Worker can load it.
import { z } from "zod";

export const VercelSettings = z.object({
  /** The image a builder sandbox starts from, before the recipe's steps run. */
  image: z.string().min(1).default("vercel/sandbox/universal"),
  architecture: z.enum(["amd64", "arm64"]).default("amd64"),
  region: z.string().min(1).optional(),
  /** The most minutes one session runs before Vercel stops it, as a stop would. The plan caps it (Hobby 45). */
  sessionMinutes: z.number().int().positive().max(1440).default(45),
});
export type VercelSettings = z.infer<typeof VercelSettings>;
