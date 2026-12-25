// Boat's settings, each with its default. The desktop (config.ts, `boat`) and the Worker (cloud/src/boat.ts) parse this one schema, so a
// default is written once. It imports nothing but zod, so the Worker can load it.
import { z } from "zod";

export const BoatSettings = z.object({
  api: z.url().default("https://boat.dev/api/v1"),
  /** The longest command timeout Boat accepts (it answers 400 invalid_timeout above it). */
  maxCommandSeconds: z.number().int().positive().default(600),
});
export type BoatSettings = z.infer<typeof BoatSettings>;
