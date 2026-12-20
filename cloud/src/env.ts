import type { User } from "./user";

/**
 * Worker bindings and settings. Settings are optional here on purpose: a missing one is a runtime error with a name
 * (see settings.ts), not a deploy-time type error. Values never come from wrangler.jsonc.
 */
export interface Env {
  USER: DurableObjectNamespace<User>;
  WORKOS_CLIENT_ID?: string;
  WORKOS_API_KEY?: string;
  PUBLIC_URL?: string;
  VAULT_KEYS?: string;
  VAULT_KEY_ID?: string;
  ENVIRONMENT?: string;
  GITHUB_APP_CLIENT_ID?: string;
  PUMP_SECONDS?: string;
  PUMP_MAX_FAILURES?: string;
  STREAM_POLL_SECONDS?: string;
  STREAM_KEEPALIVE_SECONDS?: string;
  MAX_PROMPT_BYTES?: string;
  IDLE_CHECK_SECONDS?: string;
  IDLE_STALE_MINUTES?: string;
}
