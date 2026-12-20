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

/** A positive whole number, read from the environment as text. */
const runNumber = z.coerce.number().int().positive();

export const settingsSchema = z
  .object({
    WORKOS_CLIENT_ID: z.string().min(1),
    WORKOS_API_KEY: z.string().min(1),
    PUBLIC_URL: z.url().transform((url) => url.replace(/\/+$/, "")),
    VAULT_KEYS: vaultKeys,
    VAULT_KEY_ID: z.string().min(1),
    ENVIRONMENT,
    /** The GitHub App's Client ID for device sign-in. Optional: without it, a sign-in names its Client ID in the request. */
    GITHUB_APP_CLIENT_ID: z.string().min(1).optional(),
    /** How long a terminal's pty stays open after its last client leaves, so a reconnect gets the same screen. */
    PTY_KEEP_SECONDS: z.coerce.number().int().min(0).default(60),
    /** Turns (P4.1). Each has a default, so none is needed in the environment; each is overridable there as a plain number. */
    PUMP_SECONDS: runNumber.default(3),
    PUMP_MAX_FAILURES: runNumber.default(5),
    STREAM_POLL_SECONDS: runNumber.default(1),
    STREAM_KEEPALIVE_SECONDS: runNumber.default(15),
    MAX_PROMPT_BYTES: runNumber.default(64 * 1024),
    /** Approvals (P5.2). The hook denies a tool call this many seconds after it asks; the agent's own hook timeout is the grace past that. */
    APPROVAL_SECONDS: runNumber.default(600),
    APPROVAL_GRACE_SECONDS: runNumber.default(10),
    /** Seconds between pump ticks while an approval request is open, so the client sees it at once. */
    APPROVAL_PUMP_SECONDS: runNumber.default(1),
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
  const parsed = settingsSchema.safeParse(env);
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
 * need the rest of the settings for that. Null when VAULT_KEY_ID is unset.
 */
export function activeKeyId(env: Env): string | null {
  const parsed = z.string().min(1).safeParse(env.VAULT_KEY_ID);
  return parsed.success ? parsed.data : null;
}
