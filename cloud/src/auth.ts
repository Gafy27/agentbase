// Sign-in for the owner of this deployment (owner.ts). The CLI and the desktop app open GET /auth/cli with a PKCE challenge and a
// redirect back to them: a loopback address, or the desktop app's link. The Worker serves a sign-in form. When the owner signs in, the
// browser goes back to the redirect with a one-time code, sealed to the challenge and the redirect. POST /auth/token spends that code
// with the verifier and returns a session and a refresh token. No third party takes part.
import { createHash } from "node:crypto";
import { z } from "zod";
import { HttpError, jsonBody } from "./http";
import { expiresIn, openValue, randomToken, sealValue, unexpired } from "./sealed";
import { loadSettings, vaultKeyring, type Settings } from "./settings";
import { OWNER_ID, checkLogin, ownerAccount } from "./owner";
import { callerOf, userObject, unauthorized, type RouteContext } from "./access";
import type { Keyring } from "./vault";
import type { Env } from "./env";

/** How long a sign-in code lives. The client spends it at once, so a minute is plenty. */
const CODE_SECONDS = 60;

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

/** The sign-in request a client makes: the redirect, the PKCE challenge and the client's state. The form carries these too. */
const cliStart = z.object({
  redirect_uri: loopbackRedirect,
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "a PKCE challenge (S256)"),
  code_challenge_method: z.literal("S256"),
  state: z.string().min(1).max(256),
});

/** The form posts the request back with the owner's login name and password. */
const loginForm = cliStart.extend({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
});

/** What a sealed code holds: its id (spent once), the challenge and redirect it was issued for, and when it expires (epoch seconds). */
const codeValue = z.object({
  id: z.string().min(1),
  challenge: z.string().min(1),
  redirect_uri: z.string().min(1),
  exp: z.number().refine(unexpired),
});

interface Context {
  settings: Settings;
  keyring: Keyring;
}

function context(env: Env): Context {
  const settings = loadSettings(env);
  return { settings, keyring: vaultKeyring(settings) };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** The sign-in form. The request's fields are echoed as hidden inputs, escaped; the password is never echoed. */
function loginPage(fields: Partial<z.infer<typeof loginForm>>, message?: string): string {
  const hidden = (name: string, value: string | undefined) =>
    `<input type="hidden" name="${name}" value="${escapeHtml(value ?? "")}">`;
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agentbase sign-in</title>
<style>
  body { font: 16px system-ui, sans-serif; max-width: 22rem; margin: 4rem auto; padding: 0 1rem; color: #1a1a1a; }
  label { display: block; margin-top: 1rem; }
  input[type=text], input[type=password] { width: 100%; padding: .55rem; box-sizing: border-box; font: inherit; }
  button { margin-top: 1.5rem; padding: .6rem 1.2rem; font: inherit; }
  .error { color: #b00020; }
</style>
<h1>Sign in to agentbase</h1>
${message ? `<p class="error">${escapeHtml(message)}</p>` : ""}
<form method="post" action="/auth/cli">
  ${hidden("redirect_uri", fields.redirect_uri)}
  ${hidden("code_challenge", fields.code_challenge)}
  ${hidden("code_challenge_method", "S256")}
  ${hidden("state", fields.state)}
  <label>Login <input type="text" name="username" autocomplete="username" required value="${escapeHtml(fields.username ?? "")}"></label>
  <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
  <button type="submit">Sign in</button>
</form>
`;
}

function htmlResponse(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      ...extra,
    },
  });
}

/** GET /auth/cli: the sign-in form for a client's request. Writes nothing. */
export async function cliLogin({ request, env }: RouteContext): Promise<Response> {
  context(env);
  const query = cliStart.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!query.success) throw new HttpError(400, "invalid sign-in request", { issues: z.prettifyError(query.error) });
  return htmlResponse(loginPage(query.data));
}

/**
 * POST /auth/cli: the form. A wrong login or password shows the form again. The lock refuses the check before the password is
 * compared. A right one sends the browser back to the client's redirect with a one-time code and the client's state.
 */
export async function cliSubmit({ request, env }: RouteContext): Promise<Response> {
  const ctx = context(env);
  const form = loginForm.safeParse(Object.fromEntries(await request.formData()));
  if (!form.success) throw new HttpError(400, "invalid sign-in request");
  const fields = form.data;
  const { redirect_uri: redirectUri, code_challenge: challenge, state } = fields;
  const user = userObject(env, OWNER_ID);

  const lockedFor = await user.signInLockedFor(Date.now());
  if (lockedFor !== null) {
    const minutes = Math.ceil(lockedFor / 60);
    return htmlResponse(loginPage(fields, `Too many failed sign-ins. Try again in about ${minutes} minutes.`), 429, {
      "retry-after": String(lockedFor),
    });
  }

  const ok = checkLogin(ctx.settings, fields.username, fields.password);
  await user.recordSignIn(ok, Date.now());
  if (!ok) return htmlResponse(loginPage(fields, "The login name or password is not right."), 401);

  const code = sealValue(ctx.keyring, {
    id: randomToken(16),
    challenge,
    redirect_uri: redirectUri,
    exp: expiresIn(CODE_SECONDS),
  });
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  target.searchParams.set("state", state);
  return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
}

/** The PKCE check (RFC 7636, S256): the challenge is the base64url SHA-256 of the verifier. */
function challengeMatches(verifier: string, challenge: string): boolean {
  return createHash("sha256").update(verifier).digest("base64url") === challenge;
}

/** POST /auth/token: spends a sign-in code once and returns a session and a refresh token. Any refusal is the same 400. */
export async function token({ request, env }: RouteContext): Promise<Response> {
  const ctx = context(env);
  const body = await jsonBody(request, tokenRequest);
  const code = openValue(ctx.keyring, body.code, codeValue);
  if (!code || code.redirect_uri !== body.redirect_uri || !challengeMatches(body.code_verifier, code.challenge)) {
    throw new HttpError(400, "sign-in was refused: the code or verifier is not valid");
  }
  const user = userObject(env, OWNER_ID);
  if (!(await user.spendCode(code.id, code.exp, Math.floor(Date.now() / 1000)))) {
    throw new HttpError(400, "sign-in was refused: the code was used already");
  }
  const pair = await user.signInWithTokens(ownerAccount(ctx.settings));
  return Response.json({ user_id: OWNER_ID, ...pair });
}

/** Spends the refresh token in the Authorization header and returns a new pair. Any failure is the same 401. */
export async function refresh(ctx: RouteContext): Promise<Response> {
  const caller = callerOf(ctx);
  const pair = await userObject(ctx.env, caller.userId).rotate(caller.token);
  if (!pair) throw unauthorized();
  return Response.json(pair);
}
