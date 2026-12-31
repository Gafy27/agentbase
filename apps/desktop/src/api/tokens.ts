// The cloud server's API tokens. Their routes are the Worker's own, not the contract's route table, so they are called here and not
// through client.ts. The shapes are still the contract's (src/contract/tokens.ts).

import { z } from "zod";
import { ApiTokenCreate, ApiTokenList, CreatedApiToken, type ApiToken } from "../../../../src/contract/tokens.ts";
import { ApiError, type Method, type Transport } from "./client.ts";

const Quota = z.object({ error: z.literal("quota"), limit: z.number() });

export function createTokensApi(transport: Transport) {
  async function send(method: Method, path: string, body?: unknown): Promise<unknown> {
    const reply = await transport(method, path, body);
    if (reply.status >= 200 && reply.status < 300) return reply.body;
    const quota = Quota.safeParse(reply.body);
    if (quota.success) throw new Error(`This server allows ${quota.data.limit} API tokens. Revoke one first.`);
    throw new ApiError(reply.status, reply.body);
  }

  return {
    /** The API tokens that are not revoked, newest first. The sign-ins' own tokens are left out. */
    async list(): Promise<ApiToken[]> {
      const { tokens } = ApiTokenList.parse(await send("GET", "/tokens"));
      return tokens.filter((t) => t.kind === "api" && t.revoked_at === null).reverse();
    },
    /** Makes a token. The reply is the only place its value appears. */
    async create(input: ApiTokenCreate): Promise<CreatedApiToken> {
      return CreatedApiToken.parse(await send("POST", "/tokens", ApiTokenCreate.parse(input)));
    },
    async revoke(id: string): Promise<void> {
      await send("DELETE", `/tokens/${encodeURIComponent(id)}`);
    },
  };
}
