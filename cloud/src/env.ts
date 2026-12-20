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
  QUOTA_MACHINES?: string;
  QUOTA_LIVE_SANDBOXES?: string;
  QUOTA_CONCURRENT_TURNS?: string;
  QUOTA_OPEN_TERMINALS?: string;
  QUOTA_API_TOKENS?: string;
  BACKUP_RETENTION_DAYS?: string;
  OPERATOR_KEY?: string;
  /** The backup bucket (P6.3). One per environment, named in wrangler.jsonc. Backups are JSON under backups/<user_id>/. */
  BACKUPS: R2Bucket;
  /** Rate limit bindings. Their limits live in wrangler.jsonc: Cloudflare's binding takes its limit from its own config, not from env. */
  AUTH_RATE_LIMITER: RateLimit;
  API_RATE_LIMITER: RateLimit;
  PTY_KEEP_SECONDS?: string;
  PUMP_SECONDS?: string;
  PUMP_MAX_FAILURES?: string;
  STREAM_POLL_SECONDS?: string;
  STREAM_KEEPALIVE_SECONDS?: string;
  MAX_PROMPT_BYTES?: string;
  APPROVAL_SECONDS?: string;
  APPROVAL_GRACE_SECONDS?: string;
  APPROVAL_PUMP_SECONDS?: string;
}
