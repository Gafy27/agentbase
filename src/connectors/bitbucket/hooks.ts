// Bitbucket's hooks: the sandbox's git settings, and nothing else. The connection is a key the person gives (an access token of a
// repository or workspace), so its scope is set on Bitbucket, and any connection covers a turn. The sandbox gets the placeholder and the
// gateway address, never the token.

import { z } from "zod";
import type { Env, Hooks } from "../../gateway/definition.ts";

/** Bitbucket takes no options here: an agent file lists it as `bitbucket: {}`. The token's own permissions are its limit. */
export const BitbucketOptions = z.strictObject({});

const trimSlash = (url: string) => url.replace(/\/$/, "");

export function bitbucketHooks(env: Env): Hooks {
  const web = String(env.AGENTBASE_BITBUCKET_UPSTREAM);

  return {
    options: (raw) => BitbucketOptions.parse(raw),
    covers: () => ({ scope: {} }),

    /**
     * git reads its settings from the environment only, so nothing is written to disk. The rewrite sends the web address to the gateway,
     * and the extra header carries the placeholder as git's basic password under the user `x-token-auth`, which Bitbucket takes for
     * access tokens. The REST API is reached at the same gateway address, under /2.0.
     */
    sandbox({ address, placeholder }) {
      const gateway = new URL(address);
      const basic = Buffer.from(`x-token-auth:${placeholder}`).toString("base64");
      return {
        BITBUCKET_API_URL: `${gateway.origin}/2.0`, BITBUCKET_TOKEN: placeholder, GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: `url.${gateway.origin}/.insteadOf`, GIT_CONFIG_VALUE_0: `${trimSlash(web)}/`,
        GIT_CONFIG_KEY_1: `http.${gateway.origin}/.extraHeader`, GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
      };
    },
  };
}
