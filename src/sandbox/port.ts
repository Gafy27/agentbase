// A port a sandbox publishes, and the address a computer reaches it at (the shape of SshAccess in src/local/tunnel.ts). A provider that can
// publish a port gives the `publishPort` call (its own folder, src/sandbox/<name>/driver.ts); one that cannot leaves it out, and a caller
// that needs a port says so by the provider's name.

import { z } from "zod";

export const PortAddress = z.object({
  /** The address a computer reaches the port at, as `https://...`. */
  url: z.url(),
  port: z.number().int().positive(),
});
export type PortAddress = z.infer<typeof PortAddress>;
