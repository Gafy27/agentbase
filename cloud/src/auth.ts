// Sign-in routes. The web uses /auth/login and /auth/callback with a session cookie. The CLI and desktop use
// POST /auth/token with a PKCE verifier. The user id always comes from WorkOS, never from the request path.
import { z } from "zod";
import { HttpError, jsonBody, readCookie, setCookie } from "./http";
import { expiresIn, openValue, randomToken, sealValue, unexpired } from "./sealed";
import { exchangeCode, authorizeUrl } from "./workos";
import { loadSettings, vaultKeyring, type Settings } from "./settings";
import type { Keyring } from "./vault";
import { callerOf, userObject, unauthorized, type RouteContext } from "./access";
import type { Account } from "./workos";
import type { Env } from "./env";

const STATE_COOKIE = "ab_oauth_state";
const SESSION_COOKIE = "ab_session";
const STATE_SECONDS = 600;
const SESSION_SECONDS = 3600;

const stateValue = z.object({ state: z.string().min(1), exp: z.number().refine(unexpired) });

/** The desktop app's sign-in returns to its own link scheme (apps/desktop/src-tauri/src/servers.rs). It is the only non-loopback redirect. */
const DESKTOP_REDIRECT = "agentbase://auth/callback";

/** RFC 8252: a native app listens on a loopback address and any port; the desktop app returns through its link scheme. */
const loopbackRedirect = z
  .string()
  .max(2048)
  .refine((value) => {
    if (value === DESKTOP_REDIRECT) return true;
    try {
      const url = new URL(value);
      return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
    } catch {
      return false;
    }
  }, "must be an http loopback address (127.0.0.1 or [::1]), or the desktop app's link");

const tokenRequest = z.object({
  code: z.string().min(1).max(2048),
  code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/, "a PKCE verifier (RFC 7636)"),
  redirect_uri: loopbackRedirect,
});

/** The CLI's sign-in start (P3.1): the loopback redirect and PKCE challenge the CLI made. The browser goes on to WorkOS with them. */
const cliStart = z.object({
  redirect_uri: loopbackRedirect,
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "a PKCE challenge (S256)"),
  code_challenge_method: z.literal("S256"),
  state: z.string().min(1).max(256),
});

const callbackQuery = z.object({ code: z.string().min(1).max(2048), state: z.string().min(1).max(256) });

interface Context {
  env: Env;
  settings: Settings;
  keyring: Keyring;
  secure: boolean;
}

async function context(env: Env): Promise<Context> {
  const settings = loadSettings(env);
  return { env, settings, keyring: vaultKeyring(settings), secure: settings.PUBLIC_URL.startsWith("https:") };
}

/** Writes the user row. Called only after WorkOS has confirmed the sign-in, so a refused sign-in writes nothing. */
async function recordSignIn(env: Env, account: Account): Promise<void> {
  await userObject(env, account.id).signIn(account);
}

export async function login({ env }: RouteContext): Promise<Response> {
  const ctx = await context(env);
  const state = randomToken();
  const redirectUri = `${ctx.settings.PUBLIC_URL}/auth/callback`;
  const stateCookie = sealValue(ctx.keyring, { state, exp: expiresIn(STATE_SECONDS) });
  const headers = new Headers({
    location: authorizeUrl({ clientId: ctx.settings.WORKOS_CLIENT_ID, redirectUri, state }),
  });
  headers.append(
    "set-cookie",
    setCookie(STATE_COOKIE, stateCookie, { maxAgeSeconds: STATE_SECONDS, path: "/auth", secure: ctx.secure }),
  );
  return new Response(null, { status: 302, headers });
}

export async function callback({ request, env }: RouteContext): Promise<Response> {
  const ctx = await context(env);
  const query = callbackQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!query.success) throw new HttpError(400, "sign-in was not completed");

  // The state cookie must match the state WorkOS returned. Anything else is a forged or replayed callback.
  const saved = openValue(ctx.keyring, readCookie(request, STATE_COOKIE), stateValue);
  if (!saved || saved.state !== query.data.state) throw new HttpError(400, "invalid sign-in state");

  const account = await exchangeCode({
    kind: "confidential",
    clientId: ctx.settings.WORKOS_CLIENT_ID,
    apiKey: ctx.settings.WORKOS_API_KEY,
    code: query.data.code,
  });
  await recordSignIn(env, account);

  const session = sealValue(ctx.keyring, { user_id: account.id, exp: expiresIn(SESSION_SECONDS) });
  const headers = new Headers({ location: `${ctx.settings.PUBLIC_URL}/` });
  headers.append("set-cookie", setCookie(SESSION_COOKIE, session, { maxAgeSeconds: SESSION_SECONDS, path: "/", secure: ctx.secure }));
  headers.append("set-cookie", setCookie(STATE_COOKIE, "", { maxAgeSeconds: 0, path: "/auth", secure: ctx.secure }));
  return new Response(null, { status: 302, headers });
}

/**
 * CLI sign-in start. The CLI listens on a loopback port and keeps the verifier, so WorkOS sends the browser straight back to it with the
 * code. This route only checks the redirect and the challenge, then sends the browser to WorkOS. It writes nothing.
 */
export async function cliLogin({ request, env }: RouteContext): Promise<Response> {
  const ctx = await context(env);
  const query = cliStart.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!query.success) throw new HttpError(400, "invalid sign-in request", { issues: z.prettifyError(query.error) });
  const location = authorizeUrl({
    clientId: ctx.settings.WORKOS_CLIENT_ID,
    redirectUri: query.data.redirect_uri,
    state: query.data.state,
    codeChallenge: query.data.code_challenge,
  });
  return new Response(null, { status: 302, headers: { location } });
}

/** CLI and desktop sign-in. Returns the user id and a new session and refresh token. */
export async function token({ request, env }: RouteContext): Promise<Response> {
  const ctx = await context(env);
  const body = await jsonBody(request, tokenRequest);
  const account = await exchangeCode({
    kind: "public",
    clientId: ctx.settings.WORKOS_CLIENT_ID,
    code: body.code,
    codeVerifier: body.code_verifier,
  });
  const pair = await userObject(env, account.id).signInWithTokens(account);
  return Response.json({ user_id: account.id, ...pair });
}

/** Spends the refresh token in the Authorization header and returns a new pair. Any failure is the same 401. */
export async function refresh(ctx: RouteContext): Promise<Response> {
  const caller = callerOf(ctx);
  const pair = await userObject(ctx.env, caller.userId).rotate(caller.token);
  if (!pair) throw unauthorized();
  return Response.json(pair);
}
