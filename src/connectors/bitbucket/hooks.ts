// Bitbucket's hooks: the sandbox gets the API key and the API's address, and a connect may name a Data Center base URL and username
// (directStore). The key is never sent through the gateway; git's helper is placed by the shared git assembly (src/connectors/git/).

import { z } from "zod";
import type { Env, Hooks } from "../../gateway/definition.ts";
import { bitbucketBaseUrl, bitbucketGitProvider, isBitbucketDataCenter } from "../git/bitbucket.ts";

/** Bitbucket takes no options. */
export const BitbucketOptions = z.strictObject({});

export function bitbucketHooks(env: Env): Hooks {
  const cloudApi = z.url().parse(env.AGENTBASE_BITBUCKET_API);
  return {
    options: (raw) => BitbucketOptions.parse(raw),
    covers: () => ({ scope: {} }),
    directStore: (input) => bitbucketGitProvider.store!(input),
    sandbox: ({ key, connection }) => {
      if (key === undefined) throw new Error("bitbucket: the connection's key was not opened");
      // Data Center serves its REST API under its own base URL; Cloud's API has an address of its own (the env key).
      const api = isBitbucketDataCenter(connection.details) ? `${bitbucketBaseUrl(connection.details)}/rest/api/latest` : cloudApi;
      return { BITBUCKET_API_KEY: key, BITBUCKET_API_URL: api };
    },
  };
}
