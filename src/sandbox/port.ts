// A port a sandbox publishes, and the address a computer reaches it at. A provider that can
// publish a port gives the `publishPort` call (its own folder, src/sandbox/<name>/driver.ts); one that cannot leaves it out, and a caller
// that needs a port says so by the provider's name.

import { z } from "zod";

/** The highest TCP port. */
export const MAX_PORT = 65535;

export const PortAddress = z.object({
  /** The address a computer reaches the port at, as `https://...`. */
  url: z.url(),
  port: z.number().int().positive(),
});
export type PortAddress = z.infer<typeof PortAddress>;
