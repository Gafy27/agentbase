// Bitbucket's hooks: the sandbox gets the API key and the API's address. The key is never sent through the gateway.

import { z } from "zod";
import type { Env, Hooks } from "../../gateway/definition.ts";

/** Bitbucket takes no options. */
export const BitbucketOptions = z.strictObject({});

export function bitbucketHooks(env: Env): Hooks {
  const api = z.url().parse(env.AGENTBASE_BITBUCKET_API);
  return {
    options: (raw) => BitbucketOptions.parse(raw),
    covers: () => ({ scope: {} }),
    sandbox: ({ key }) => {
      if (key === undefined) throw new Error("bitbucket: the connection's key was not opened");
      return { BITBUCKET_API_KEY: key, BITBUCKET_API_URL: api };
    },
  };
}
