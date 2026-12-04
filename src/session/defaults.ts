// The defaults a session runs with when its automation does not set them (P14.1 D2). Nothing else in the code holds these values.
// The model is not here: it is the default row of the models table (D11), and its harness comes with that row.

import { z } from "zod";
import { Connectors } from "../agent-spec/schema.ts";
import { registry } from "../gateway/registry.ts";

const Rule = z.object({ tool: z.string(), match: z.string().nullable() });
const Permissions = z.object({ allow: z.array(Rule), deny: z.array(Rule) });

/** Reads and search, and a shell. Edits go through the harness's own accept-edits mode (P3.2). */
const DEFAULT_ALLOWED = ["read", "grep", "glob", "bash"];

export const DEFAULT_PERMISSIONS = Permissions.parse({
  allow: DEFAULT_ALLOWED.map((tool) => ({ tool, match: null })),
  deny: [],
});

/** No instructions: the harness runs on its own defaults. */
export const DEFAULT_INSTRUCTIONS: { content: { text: string } }[] = [];

/** P14.1 D5, P15.2 D9: with no automation, every usable connection of each connector that has defaults is wired in. */
export const DEFAULT_CONNECTORS = Connectors.parse(Object.fromEntries(registry.flatMap((def) => (def.defaults === undefined ? [] : [[def.name, def.defaults]]))));
