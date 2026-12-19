// Codex's login (`~/.codex/auth.json`): an OpenAI API key, or the ChatGPT tokens Codex keeps after a sign-in. The file is placed in the
// agent's config dir (CODEX_HOME) before a run; Codex may refresh the tokens there, and the refreshed file is read back.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const AUTH_FILE = "auth.json";

/** The shape of Codex's auth file: an API key, or the tokens of a sign-in. Either one is a login. */
export const AuthFile = z
  .object({
    OPENAI_API_KEY: z.string().min(1).nullish(),
    tokens: z.object({ access_token: z.string().min(1) }).passthrough().nullish(),
  })
  .passthrough()
  .refine((auth) => auth.OPENAI_API_KEY || auth.tokens, "the file holds neither an API key nor tokens");
export type AuthFile = z.infer<typeof AuthFile>;

export const parseAuth = (text: string): AuthFile => AuthFile.parse(JSON.parse(text));

/** The token a refresh keeps the same: the sign-in's access token, else the API key. */
export const tokenOf = (text: string): string => {
  const auth = parseAuth(text);
  return auth.tokens?.access_token ?? auth.OPENAI_API_KEY ?? "";
};

/** The login file for an OpenAI API key: the form Codex itself writes for `codex login --with-api-key`. */
export const fromApiKey = (key: string): string => JSON.stringify(AuthFile.parse({ OPENAI_API_KEY: key }));

/** The kind of a pasted OpenAI secret, or null. Anthropic's `sk-ant-` keys are not OpenAI's. */
export const kindOf = (secret: string) => (secret.startsWith("sk-") && !secret.startsWith("sk-ant-") ? "api-key" : null);

/** The login on this computer: Codex's own auth file. Throws, with the message the person sees, when there is none. */
export function localLogin(): string {
  const file = join(homedir(), ".codex", AUTH_FILE);
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw new Error("no Codex login on this computer: run codex and sign in, then run login codex again");
}

/** The OAuth client Codex itself signs in with. Its refresh endpoint is the one `codex` calls when its own access token runs out. */
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_URL = "https://auth.openai.com/oauth/token";

/** A login whose refresh token OpenAI no longer accepts. Only signing in again fixes it. */
export class LoginExpired extends Error {}

/** When the access token runs out, in ms since the epoch, or null when the login holds no sign-in token (an API key) or the token has no `exp`. */
export const expiresAt = (text: string): number | null => {
  const auth = parseAuth(text);
  const access = auth.tokens?.access_token;
  if (!access) return null;
  try {
    const claims = JSON.parse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
};

/**
 * Whether a sign-in token is due for a refresh now: its access token runs out within `marginMs`. A login with no expiry is never due: it is
 * an API key, or a token with no `exp`.
 */
export const refreshDue = (text: string, now: number, marginMs: number): boolean => {
  const at = expiresAt(text);
  return at !== null && at - now < marginMs;
};

/**
 * Trades the sign-in's refresh token for new tokens, as `codex` does when its access token runs out. OpenAI rotates the refresh token,
 * so the returned file replaces the stored one in full. Throws LoginExpired when OpenAI refuses the refresh token for good, and a plain
 * Error for anything else (a network failure, a server error), which leaves the stored login as it is.
 */
export async function refreshLogin(text: string, fetcher: typeof fetch = fetch, now: Date = new Date()): Promise<string> {
  const auth = parseAuth(text);
  const refreshToken = auth.tokens?.refresh_token;
  if (!auth.tokens || !refreshToken) throw new Error("this Codex login has no sign-in to refresh");
  let response: Response;
  try {
    response = await fetcher(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: refreshToken }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error("could not reach OpenAI to refresh the Codex login");
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
    const code = typeof body.error === "object" && body.error !== null ? (body.error as { code?: unknown }).code : (body.error ?? body.code);
    const permanent =
      response.status === 401 ||
      (response.status === 400 && code === "invalid_grant") ||
      ["refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"].includes(String(code));
    if (permanent) throw new LoginExpired("the Codex sign-in expired: run login codex again");
    throw new Error(`OpenAI answered ${response.status} when refreshing the Codex login`);
  }
  const fresh = (await response.json()) as { id_token?: unknown; access_token?: unknown; refresh_token?: unknown };
  const access = typeof fresh.access_token === "string" && fresh.access_token ? fresh.access_token : null;
  if (!access) throw new Error("OpenAI sent no access token for the Codex login");
  // Fields OpenAI leaves out of a refresh keep their stored values, as codex does.
  const next = {
    ...JSON.parse(text),
    tokens: {
      ...auth.tokens,
      access_token: access,
      refresh_token: typeof fresh.refresh_token === "string" && fresh.refresh_token ? fresh.refresh_token : refreshToken,
      id_token: typeof fresh.id_token === "string" && fresh.id_token ? fresh.id_token : auth.tokens.id_token,
    },
    last_refresh: now.toISOString(),
  };
  return `${JSON.stringify(next, null, 2)}\n`;
}
