// Firecrawl's hooks (P12.1 D9): any connection covers a turn, and the sandbox gets the placeholder and the gateway address, never the key.

import { z } from "zod";
import type { Env, Hooks } from "../../gateway/definition.ts";

/** Firecrawl takes no options: an agent file lists it as `firecrawl: {}`. */
export const FirecrawlOptions = z.strictObject({});

export function firecrawlHooks(_env: Env): Hooks {
  return {
    options: (raw) => FirecrawlOptions.parse(raw),
    covers: () => ({ scope: {} }),
    sandbox: ({ address, placeholder }) => ({ FIRECRAWL_API_KEY: placeholder, FIRECRAWL_API_URL: address }),
  };
}
