import { createHash } from "node:crypto";
import { z } from "zod";
import { VaultKey, type Keyring } from "./vault";
import type { Env } from "./env";

/** VAULT_KEYS is a JSON object of key id to key, so keys can rotate with a new id. */
const vaultKeys = z
  .string()
  .transform((value, ctx) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "must be a JSON object" });
      return z.NEVER;
    }
  })
  .pipe(z.record(z.string().min(1), VaultKey));

/** The key id ENCRYPTION_KEY is stored under. A deployment that types one secret never has to name it. */
export const ENCRYPTION_KEY_ID = "default";

/**
 * The vault key from ENCRYPTION_KEY, the one secret an installer types. A value that is 32 random bytes in base64 (openssl rand -base64
 * 32) is the key itself. Anything else is a passphrase of at least 32 characters, and its key is the SHA-256 of a fixed label and the
 * passphrase. A passphrase this long is not guessable, so the hash needs no salt or work factor.
 */
export function keyFromEncryptionKey(text: string): string {
  const decoded = Buffer.from(text, "base64");
  if (decoded.length === 32 && decoded.toString("base64") === text) return text;
  return createHash("sha256").update(`agentbase vault key v1\n${text}`).digest("base64");
}

/**
 * The vault settings as the keyring reads them. VAULT_KEYS and VAULT_KEY_ID win when set, so rotation still works. Otherwise
 * ENCRYPTION_KEY stands in for them. Neither set, or a passphrase under 32 characters, names ENCRYPTION_KEY.
 */
function vaultOf(env: Env): { VAULT_KEYS?: string; VAULT_KEY_ID?: string } {
  if (env.VAULT_KEYS !== undefined) return { VAULT_KEYS: env.VAULT_KEYS, VAULT_KEY_ID: env.VAULT_KEY_ID };
  const text = env.ENCRYPTION_KEY;
  if (typeof text !== "string" || text.length < 32) throw new SettingsError(["ENCRYPTION_KEY"]);
  return {
    VAULT_KEYS: JSON.stringify({ [ENCRYPTION_KEY_ID]: keyFromEncryptionKey(text) }),
    VAULT_KEY_ID: env.VAULT_KEY_ID ?? ENCRYPTION_KEY_ID,
  };
}

/** The deployment's name. Each environment has its own Worker, User namespace and owner login, so nothing crosses between them. */
export const ENVIRONMENT = z.enum(["development", "staging", "production"]);
export type Environment = z.infer<typeof ENVIRONMENT>;

/** The per-user quotas, by the name a 429 carries. Each has a setting QUOTA_<NAME>, so an environment sets its own limit. */
export const QUOTA = z.enum(["machines", "live_sandboxes", "concurrent_turns", "open_terminals", "api_tokens"]);
export type Quota = z.infer<typeof QUOTA>;

/** A whole number of at least 1, read from the environment as text, with a default for when the setting is unset. */
const positiveInt = (fallback: number) => z.coerce.number().int().min(1).default(fallback);

export const settingsSchema = z
  .object({
    /** The owner's login name, and the password (a Worker secret). Both are checked in owner.ts. The password is at least 12 characters. */
    OWNER_USERNAME: z.string().min(1).max(64).regex(/^\S+$/, "no spaces").default("owner"),
    OWNER_PASSWORD: z.string().min(12).max(256),
    VAULT_KEYS: vaultKeys,
    VAULT_KEY_ID: z.string().min(1),
    ENVIRONMENT,
    /** The GitHub App's Client ID for device sign-in. Not a secret. Defaults to the agentbase App. */
    GITHUB_APP_CLIENT_ID: z.string().min(1).default("Iv23liv6sHimEfVTA4Db"),
    /** The GitHub App's URL name (github.com/apps/<slug>), which the install page is built from. */
    GITHUB_APP_SLUG: z.string().regex(/^[a-z0-9-]{1,100}$/).default("agentbase-cloud"),
    // The turn and terminal quotas are read by the routes that start those (P4, P5).
    QUOTA_MACHINES: positiveInt(10),
    QUOTA_LIVE_SANDBOXES: positiveInt(3),
    QUOTA_CONCURRENT_TURNS: positiveInt(2),
    QUOTA_OPEN_TERMINALS: positiveInt(4),
    QUOTA_API_TOKENS: positiveInt(20),
    /** How many daily backups a user keeps in R2 (P6.3). Older ones are deleted when the next backup is written. */
    BACKUP_RETENTION_DAYS: positiveInt(30),
    /** The bearer key of the operator routes (restore, backup now). Optional: without it, those routes refuse every caller. */
    OPERATOR_KEY: z.string().min(32).optional(),
    /** How long an ADE install may take on the sandbox, in minutes, and how often its exit status and published URL are read (src/ades.ts). */
    ADE_INSTALL_MINUTES: positiveInt(15),
    ADE_POLL_MS: positiveInt(1000),
    /** How long a terminal's pty stays open after its last client leaves, so a reconnect gets the same screen. */
    PTY_KEEP_SECONDS: z.coerce.number().int().min(0).default(60),
    /** Turns (P4.1). Each has a default, so none is needed in the environment; each is overridable there as a plain number. */
    PUMP_SECONDS: positiveInt(3),
    PUMP_MAX_FAILURES: positiveInt(5),
    STREAM_POLL_SECONDS: positiveInt(1),
    STREAM_KEEPALIVE_SECONDS: positiveInt(15),
    MAX_PROMPT_BYTES: positiveInt(64 * 1024),
    /** Approvals (P5.2). The hook denies a tool call this many seconds after it asks; the agent's own hook timeout is the grace past that. */
    APPROVAL_SECONDS: positiveInt(600),
    APPROVAL_GRACE_SECONDS: positiveInt(10),
    /** Seconds between pump ticks while an approval request is open, so the client sees it at once. */
    APPROVAL_PUMP_SECONDS: positiveInt(1),
  })
  .superRefine((settings, ctx) => {
    if (settings.VAULT_KEYS && !Object.hasOwn(settings.VAULT_KEYS, settings.VAULT_KEY_ID)) {
      ctx.addIssue({ code: "custom", path: ["VAULT_KEY_ID"], message: "must name a key in VAULT_KEYS" });
    }
  });

export type Settings = z.infer<typeof settingsSchema>;

/** Thrown when settings are missing or malformed. The message names the settings and never their values. */
export class SettingsError extends Error {
  constructor(readonly names: string[]) {
    super(`missing or invalid settings: ${names.join(", ")}`);
  }
}

export function loadSettings(env: Env): Settings {
  const parsed = settingsSchema.safeParse({ ...env, ...vaultOf(env) });
  if (parsed.success) return parsed.data;
  const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "settings")))];
  throw new SettingsError(names);
}

/** The keyring from the settings. The active key is the one VAULT_KEY_ID names; every key stays to open old values. */
export function vaultKeyring(settings: Settings): Keyring {
  const all = Object.entries(settings.VAULT_KEYS).map(([id, key]) => ({ id, key }));
  const active = all.find((entry) => entry.id === settings.VAULT_KEY_ID);
  if (!active) throw new SettingsError(["VAULT_KEY_ID"]);
  return { active, all };
}

/** The keyring the Worker seals and opens with. Every route that touches a secret uses this, so it is loaded in one place. */
export function keyringOf(env: Env): Keyring {
  return vaultKeyring(loadSettings(env));
}

/**
 * The active key id, read alone and without throwing. The User object uses it to see whether key rotation is due, and it does not
 * need the rest of the settings for that. Null when no vault key is configured.
 */
export function activeKeyId(env: Env): string | null {
  try {
    return vaultOf(env).VAULT_KEY_ID ?? null;
  } catch {
    return null;
  }
}
