// Renews a GitHub App sign-in's token before it ends (the local server's renewGitHubSignIns, src/connectors/github/sign-in.ts). A user token
// of a GitHub App ends after a few hours, and its refresh token renews it. A refresh token is single-use, so the renewed pair replaces the
// stored one only while the stored token is still the one that was read (User.renewConnection). A forge call renews the token it is about to
// use, so no renewal runs in the background.
import { z } from "zod";
import type { UserStub } from "./access";
import { ForgeDetails, LIMITS, USER_AGENT, type UsableConnection } from "./connections";
import { HttpError } from "./http";
import { log } from "./log";
import { keyringOf, loadSettings } from "./settings";
import { openColumn, sealColumn } from "./vault";
import type { Env } from "./env";

/** The answers GitHub gives a refresh that ends the sign-in for good: the refresh token is spent or the App no longer accepts it. */
const ENDED = new Set(["bad_refresh_token", "incorrect_client_credentials", "unauthorized_client", "invalid_grant"]);

const Grant = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(),
});
const OAuthError = z.looseObject({ error: z.string(), error_description: z.string().optional() });

/**
 * The token a forge call uses for a connection. When the stored token ends within GITHUB_RENEW_MARGIN_MINUTES, it is renewed first and the
 * renewed pair is stored. A refused refresh marks the connection broken and answers 409, so the person signs in again. A failed call keeps the
 * stored token: the call is tried again next time, while that token still works.
 */
export async function usableForgeToken(env: Env, user: UserStub, userId: string, connection: UsableConnection): Promise<string> {
  const keyring = keyringOf(env);
  const stored = openColumn(keyring, connection.sealed, connection.sealed_key_id);
  if (connection.renewal === null || connection.expires_at === null) return stored;
  const marginMs = loadSettings(env).GITHUB_RENEW_MARGIN_MINUTES * 60_000;
  if (Date.parse(connection.expires_at) >= Date.now() + marginMs) return stored;

  const details = ForgeDetails.safeParse(connection.details ? JSON.parse(connection.details) : null);
  if (!details.success || details.data.app === undefined) {
    const reason = "the GitHub sign-in names no App to renew with: sign in to GitHub again";
    await user.breakConnection(userId, connection.id, reason);
    throw new HttpError(409, reason);
  }
  const refresh = openColumn(keyring, connection.renewal, connection.renewal_key_id);
  const base = details.data.base_url.replace(/\/+$/, "");
  let answer: { status: number; body: unknown };
  try {
    const res = await fetch(`${base}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
      body: new URLSearchParams({ client_id: details.data.app.client_id, grant_type: "refresh_token", refresh_token: refresh }).toString(),
      signal: AbortSignal.timeout(LIMITS.callSeconds * 1000),
    });
    answer = { status: res.status, body: await res.json().catch(() => null) };
  } catch (err) {
    log("error", "github sign-in renewal did not answer", { error: err instanceof Error ? err.name : "unknown" });
    return stored;
  }

  const grant = Grant.safeParse(answer.body);
  if (answer.status === 200 && grant.success) {
    const now = Date.now();
    const { access_token, expires_in, refresh_token } = grant.data;
    await user.renewConnection(userId, connection.id, connection.sealed, {
      sealed: sealColumn(keyring, access_token),
      expires_at: expires_in === undefined ? null : new Date(now + expires_in * 1000).toISOString(),
      // GitHub may keep the refresh token it was given: the stored one is then kept, sealed again under the current key.
      renewal: sealColumn(keyring, refresh_token ?? refresh),
    });
    return access_token;
  }

  const error = OAuthError.safeParse(answer.body);
  if (error.success && ENDED.has(error.data.error)) {
    const reason = "the GitHub sign-in ended: sign in to GitHub again";
    await user.breakConnection(userId, connection.id, reason);
    throw new HttpError(409, reason);
  }
  log("error", "github sign-in renewal was refused", { status: answer.status });
  return stored;
}
