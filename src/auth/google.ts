// Sign in with Google (P1.5): OpenID Connect, authorization-code flow. Google says whose email this is; the server still issues
// its own one-time code, so the CLI handoff (D5) is unchanged. The handoff travels through Google in a state value signed with
// the server secret, and a cookie holding a nonce ties that state to this browser, so a link cannot log someone else in.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { Email } from "../storage/entities.ts";
import { AuthError, Handoff } from "./auth.ts";

/** AGENTBASE_PUBLIC_URL is the address the browser uses to reach this server. Google returns the browser to <publicUrl>/auth/google/callback. */
export const GoogleConfig = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  publicUrl: z.url({ protocol: /^https?$/ }).transform((url) => url.replace(/\/+$/, "")),
});
export type GoogleConfig = z.infer<typeof GoogleConfig>;

export const START_PATH = "/auth/google";
export const CALLBACK_PATH = "/auth/google/callback";
const COOKIE = "agentbase_google_state";
const STATE_SECONDS = 10 * 60;
const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";

const redirectUri = (google: GoogleConfig) => `${google.publicUrl}${CALLBACK_PATH}`;

// --- The state value: the handoff, a nonce and an expiry, signed. ---

type HandoffFields = z.infer<typeof Handoff>;

const Signed = Handoff.extend({ nonce: z.string().min(1), expires: z.number() });

/** The HMAC key is derived from the server secret, so the vault key is never used for signing. */
const stateKey = (secret: Buffer) => createHmac("sha256", secret).update("google-oauth-state").digest();
const mac = (key: Buffer, body: string) => createHmac("sha256", key).update(body).digest();

export function sealState(secret: Buffer, handoff: HandoffFields, nonce: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ ...handoff, nonce, expires: now + STATE_SECONDS * 1000 })).toString("base64url");
  return `${body}.${mac(stateKey(secret), body).toString("base64url")}`;
}

/** Returns the handoff only when the signature is right, the state has not expired, and it belongs to this browser's nonce. */
export function openState(secret: Buffer, value: string, nonce: string | undefined, now = Date.now()): HandoffFields | null {
  const [body, given, extra] = value.split(".");
  if (!body || !given || extra !== undefined || !nonce) return null;
  const expected = mac(stateKey(secret), body);
  const actual = Buffer.from(given, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  const parsed = Signed.safeParse(JSON.parse(Buffer.from(body, "base64url").toString()));
  if (!parsed.success || parsed.data.nonce !== nonce || parsed.data.expires < now) return null;
  return { redirect: parsed.data.redirect, state: parsed.data.state };
}

// --- The browser leg: where to send the person, and the cookie that binds the nonce to this browser. ---

export function authorizeUrl(google: GoogleConfig, state: string): string {
  const url = new URL(AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: google.clientId, redirect_uri: redirectUri(google), response_type: "code",
    scope: "openid email", state, prompt: "select_account",
  }).toString();
  return url.href;
}

export const newNonce = () => randomBytes(16).toString("base64url");

/** Set on the start of sign-in and cleared on the callback. Path-limited, so it is sent to the callback and nowhere else. */
export function stateCookie(google: GoogleConfig, nonce: string, maxAge: number): string {
  return `${COOKIE}=${nonce}; Path=${START_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${google.publicUrl.startsWith("https:") ? "; Secure" : ""}`;
}

export function readNonce(req: IncomingMessage): string | undefined {
  const pair = req.headers.cookie?.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
  return pair?.slice(COOKIE.length + 1) || undefined;
}

// --- The back channel: Google's code becomes a verified email. Google is called over TLS, so its answer is trusted as is. ---

const Tokens = z.object({ access_token: z.string().min(1) });
const UserInfo = z.object({ email: z.string(), email_verified: z.boolean() });

/** Returns the email Google verified for the person who signed in. Anything Google does not confirm is refused. */
export async function verifiedEmail(google: GoogleConfig, code: string, send: typeof fetch): Promise<string> {
  const exchanged = await send(TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code, client_id: google.clientId, client_secret: google.clientSecret, redirect_uri: redirectUri(google), grant_type: "authorization_code",
    }),
  });
  const tokens = Tokens.safeParse(exchanged.ok ? await exchanged.json() : null);
  if (!tokens.success) throw new AuthError("Google sign-in did not complete. Try again.");

  const info = await send(USERINFO, { headers: { authorization: `Bearer ${tokens.data.access_token}` } });
  const user = UserInfo.safeParse(info.ok ? await info.json() : null);
  if (!user.success) throw new AuthError("Google sign-in did not complete. Try again.");
  if (!user.data.email_verified) throw new AuthError("Google has not verified this email address.");
  return Email.parse(user.data.email);
}
