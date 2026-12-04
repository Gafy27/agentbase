// The model provider's hooks (P9.1 D3, P10.1 D5): the sender's subscription pays when they have one, else the org's key. A subscription
// goes upstream as a bearer token and an org key as x-api-key. The sandbox never sees either (L1).

import { ConnectorRefused, type Env, type Hooks } from "../../gateway/definition.ts";
import { payerFor } from "../../credentials/credentials.ts";
import { open } from "../../credentials/vault.ts";

export function anthropicHooks(_env: Env): Hooks {
  return {
    async mint(caller, secret) {
      const payer = payerFor({ subscription: caller.subscription !== null, api_key: caller.api_key !== null });
      const sealed = payer === "subscription" ? caller.subscription : payer === "api_key" ? caller.api_key : null;
      if (!payer || !sealed) throw new ConnectorRefused(401, "the subscription is missing or expired, and the org has no key");
      return {
        token: open(secret, Buffer.from(sealed)),
        // In-flight requests are counted per paying person or per org, so one subscription cannot use up the org's key.
        slot: `${payer === "subscription" ? caller.user_id : caller.org_id}:anthropic`,
        auth: payer === "subscription" ? "bearer" : { header: "x-api-key" },
      };
    },
  };
}
