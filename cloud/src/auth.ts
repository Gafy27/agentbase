// Sign-in routes. There is one login, the owner's password (owner.ts). The web signs in with a form at /auth/login and a session
// cookie. The CLI and desktop post the password to /auth/token and get a token pair. The user id is always the owner's.
import { z } from "zod";
import { HttpError, jsonBody, setCookie } from "./http";
import { expiresIn, sealValue } from "./sealed";
import { loadSettings, vaultKeyring, type Settings } from "./settings";
import type { Keyring } from "./vault";
import { callerOf, userObject, unauthorized, type RouteContext } from "./access";
import { OWNER_ID, password, passwordMatches } from "./owner";
import type { Env } from "./env";

const SESSION_COOKIE = "ab_session";
const SESSION_SECONDS = 3600;

const tokenRequest = z.object({ password }).strict();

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

/** The sign-in page. It posts the password back to this same path, so a browser needs nothing else. */
function loginPage(message = ""): Response {
  const notice = message ? `<p role="alert">${message}</p>` : "";
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in</title></head>
<body>
<main>
<h1>Sign in</h1>
${notice}
<form method="post" action="/auth/login">
<label>Password <input type="password" name="password" autocomplete="current-password" required></label>
<button type="submit">Sign in</button>
</form>
</main>
</body>
</html>`;
  return new Response(html, { status: message ? 401 : 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

/** The page with its form. Shown to a browser that has not signed in. Loads the settings first, so a missing one is named here too. */
export async function login({ env }: RouteContext): Promise<Response> {
  loadSettings(env);
  return loginPage();
}

/**
 * The web form's post. A post from another site is refused before the password is read. A right password sets the session
 * cookie and sends the browser home; a wrong one shows the form again with 401 and sets nothing.
 */
export async function submitLogin({ request, env }: RouteContext): Promise<Response> {
  const ctx = await context(env);
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== ctx.settings.PUBLIC_URL) throw new HttpError(403, "sign-in must come from this site");

  const form = await request.formData().catch(() => null);
  const parsed = password.safeParse(form?.get("password"));
  if (!parsed.success || !(await passwordMatches(parsed.data, ctx.settings.OWNER_PASSWORD_HASH))) {
    return loginPage("The password is not right.");
  }

  await userObject(env, OWNER_ID).signIn();
  const session = sealValue(ctx.keyring, { user_id: OWNER_ID, exp: expiresIn(SESSION_SECONDS) });
  const headers = new Headers({ location: `${ctx.settings.PUBLIC_URL}/` });
  headers.append("set-cookie", setCookie(SESSION_COOKIE, session, { maxAgeSeconds: SESSION_SECONDS, path: "/", secure: ctx.secure }));
  return new Response(null, { status: 302, headers });
}

/** CLI and desktop sign-in. Returns the owner's user id and a new session and refresh token. A wrong password writes nothing. */
export async function token({ request, env }: RouteContext): Promise<Response> {
  const ctx = await context(env);
  const body = await jsonBody(request, tokenRequest);
  if (!(await passwordMatches(body.password, ctx.settings.OWNER_PASSWORD_HASH))) {
    throw new HttpError(401, "sign-in was refused: the password is not right");
  }
  const pair = await userObject(env, OWNER_ID).signInWithTokens();
  return Response.json({ user_id: OWNER_ID, ...pair });
}

/** Spends the refresh token in the Authorization header and returns a new pair. Any failure is the same 401. */
export async function refresh(ctx: RouteContext): Promise<Response> {
  const caller = callerOf(ctx);
  const pair = await userObject(ctx.env, caller.userId).rotate(caller.token);
  if (!pair) throw unauthorized();
  return Response.json(pair);
}
