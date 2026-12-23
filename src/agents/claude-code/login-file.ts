// Claude Code's login file: the shape of its credentials file, and the kind of a pasted secret. Host-free, so the Worker can import it
// (src/agents/login-shapes.ts). The login on a laptop, which reads the file or the Keychain, is in login.ts.

import { z } from "zod";

/** The name of the credentials file in Claude Code's config dir. */
export const CREDENTIALS_FILE = ".credentials.json";

/**
 * The shape of Claude Code's own credentials file. The access token is required. The refresh token and the expiry are read when the file
 * has them: a refresh token is what lets the sandbox refresh the login itself. Claude Code 2.1.354 writes `refreshToken: null` and
 * `expiresAt: null` for a claude.ai sign-in, so a login without them is accepted; the sandbox then cannot refresh it, and it works until
 * its access token expires.
 */
export const CredentialsFile = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1).nullable().optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
  }).passthrough(),
}).passthrough();
export type CredentialsFile = z.infer<typeof CredentialsFile>;

/** Parses a Claude Code credentials file, as the laptop has it or as the sandbox wrote it back. */
export const parseCredentials = (text: string): CredentialsFile => CredentialsFile.parse(JSON.parse(text));

/** The token a refresh keeps the same: the sign-in's access token. */
export const tokenOf = (text: string): string => parseCredentials(text).claudeAiOauth.accessToken;

/** The prefix of a Claude Code subscription token (`claude setup-token`). Any other `sk-ant-` token is an API key. */
const SUBSCRIPTION_PREFIX = "sk-ant-oat";
const API_KEY_PREFIX = "sk-ant-";

/** The kind of a pasted Claude secret, or null when it is not one. */
export const kindOf = (secret: string) => (secret.startsWith(SUBSCRIPTION_PREFIX) ? "subscription" : secret.startsWith(API_KEY_PREFIX) ? "api-key" : null);
