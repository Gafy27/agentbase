// The login page and the CLI handoff (P1.4 D5). The browser fills in the form, or signs in with Google (P1.5); on success it goes
// back to the CLI's localhost callback with a one-time code. The CLI trades the code for a token (POST /token) and revokes it on logout.
// These routes need no bearer token, so server.ts dispatches them before it checks one.

import type { IncomingMessage, ServerResponse } from "node:http";
import { json, text } from "node:stream/consumers";
import { z } from "zod";
import type { Db } from "../storage/store.ts";
import { AuthError, Handoff, exchangeCode, googleAccount, issueCode, login, logout, signup } from "./auth.ts";
import {
  authorizeUrl, CALLBACK_PATH, GoogleConfig, newNonce, openState, readNonce, sealState, START_PATH, stateCookie, verifiedEmail,
} from "./google.ts";

export interface Ctx {
  db: Db; req: IncomingMessage; res: ServerResponse; url: URL; ip: string;
  /** The server secret: it signs the Google state. */
  secret: Buffer;
  /** Present when Google sign-in is configured. */
  google?: GoogleConfig;
  /** Injected in tests; the server uses the global fetch. */
  fetch: typeof fetch;
}
type HandoffFields = z.infer<typeof Handoff>;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// The Google "G" mark, in Google's colours, as Google's sign-in guidance asks.
const GOOGLE_MARK = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.5l6.7-6.7C35.6 2.4 30.2 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.8 6C12.3 13.2 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.5 5.8c4.4-4 7-10 7-17.5z"/><path fill="#FBBC05" d="M10.4 28.8c-.5-1.4-.8-3-.8-4.8s.3-3.3.8-4.8l-7.8-6C.9 16.5 0 20.1 0 24s.9 7.5 2.6 10.8l7.8-6z"/><path fill="#34A853" d="M24 48c6.5 0 12-2.1 16-5.8l-7.5-5.8c-2.1 1.4-4.8 2.3-8.5 2.3-6.3 0-11.7-3.7-13.6-9.2l-7.8 6C6.5 42.6 14.6 48 24 48z"/></svg>`;

const STYLE = `
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #fff; color: #111;
    font: 16px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; }
  .card { width: min(360px, 92vw); }
  h1 { font-size: 24px; font-weight: 600; margin: 0 0 20px; }
  form { display: flex; flex-direction: column; gap: 14px; }
  label { display: flex; flex-direction: column; gap: 6px; font-size: 14px; color: #344054; }
  input { font: inherit; padding: 10px 12px; border: 1px solid #d0d5dd; border-radius: 8px; }
  input:focus { outline: 2px solid #111; outline-offset: 1px; }
  button, .google { font: inherit; font-weight: 500; padding: 10px 12px; border-radius: 8px; cursor: pointer; text-align: center; }
  .primary { background: #111; color: #fff; border: 1px solid #111; }
  .secondary, .google { background: #fff; color: #111; border: 1px solid #d0d5dd; }
  .google { display: flex; align-items: center; justify-content: center; gap: 10px; text-decoration: none; box-sizing: border-box; width: 100%; }
  .or { text-align: center; color: #667085; font-size: 13px; margin: 16px 0; }
  .error { color: #b42318; background: #fef3f2; border-radius: 8px; padding: 10px 12px; font-size: 14px; margin: 0 0 16px; }`;

function loginPage(res: ServerResponse, status: number, handoff: HandoffFields, message: string, google?: GoogleConfig): void {
  const handoffQuery = new URLSearchParams({ redirect: handoff.redirect, state: handoff.state }).toString();
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Log in</title>
<style>${STYLE}
</style>
<main class="card">
  <h1>Log in</h1>
  ${message ? `<p class="error">${esc(message)}</p>` : ""}
  ${google ? `<a class="google" href="${START_PATH}?${esc(handoffQuery)}">${GOOGLE_MARK}Log in with Google</a>
  <p class="or">or</p>` : ""}
  <form method="post" action="/login">
    <input type="hidden" name="redirect" value="${esc(handoff.redirect)}">
    <input type="hidden" name="state" value="${esc(handoff.state)}">
    <label>Email <input name="email" type="email" required autocomplete="username"></label>
    <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
    <button class="primary">Log in</button>
    <button class="secondary" formaction="/signup">Create account</button>
  </form>
</main>`);
}

/** Runs an attempt that yields a user id. On success the browser is sent to the callback with the code; on failure the page is shown again. */
async function complete(db: Db, res: ServerResponse, handoff: HandoffFields, google: GoogleConfig | undefined,
  attempt: () => Promise<string>): Promise<void> {
  try {
    const code = await issueCode(db, await attempt());
    const back = new URL(handoff.redirect);
    back.searchParams.set("code", code);
    back.searchParams.set("state", handoff.state);
    res.writeHead(302, { location: back.href }).end();
  } catch (err) {
    if (err instanceof AuthError) return loginPage(res, 401, handoff, err.message, google);
    if (err instanceof z.ZodError) return loginPage(res, 400, handoff, err.issues[0]!.message, google);
    throw err;
  }
}

/** Runs one form post: the password login or the signup. */
const enter = (attempt: (form: Record<string, string>) => Promise<string>) => async ({ db, req, res, google }: Ctx) => {
  const form = Object.fromEntries(new URLSearchParams(await text(req)));
  await complete(db, res, Handoff.parse(form), google, () => attempt(form));
};

const notFound = (res: ServerResponse) => void res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");

export const authRoutes: Record<string, (c: Ctx) => Promise<void>> = {
  "GET /login": async ({ res, url, google }) => loginPage(res, 200, Handoff.parse(Object.fromEntries(url.searchParams)), "", google),
  "POST /login": (c) => enter((form) => login(c.db, form, c.ip))(c),
  "POST /signup": (c) => enter((form) => signup(c.db, form))(c),

  // Google sign-in: start sends the browser to Google with a signed state and a nonce cookie; the callback checks both.
  [`GET ${START_PATH}`]: async ({ res, url, secret, google }) => {
    if (!google) return notFound(res);
    const handoff = Handoff.parse(Object.fromEntries(url.searchParams));
    const nonce = newNonce();
    const state = sealState(secret, handoff, nonce);
    res.writeHead(302, { location: authorizeUrl(google, state), "set-cookie": stateCookie(google, nonce, 600) }).end();
  },

  [`GET ${CALLBACK_PATH}`]: async ({ db, req, res, url, secret, google, fetch }) => {
    if (!google) return notFound(res);
    res.setHeader("set-cookie", stateCookie(google, "", 0)); // the nonce is single-use, whatever happens next
    const handoff = openState(secret, url.searchParams.get("state") ?? "", readNonce(req));
    if (!handoff) return void res.writeHead(400, { "content-type": "text/plain; charset=utf-8" })
      .end("Google sign-in could not be verified. Start again from the login page.");
    const code = url.searchParams.get("code");
    if (!code) return loginPage(res, 401, handoff, "Google sign-in was not completed.", google);
    await complete(db, res, handoff, google, async () => googleAccount(db, await verifiedEmail(google, code, fetch)));
  },

  "POST /token": async ({ db, req, res }) => {
    const { code } = z.object({ code: z.string().min(1) }).parse(await json(req));
    const token = await exchangeCode(db, code); // before the headers: a refused code must not send a 200
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token }));
  },

  "POST /logout": async ({ db, req, res }) => {
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    if (token) await logout(db, token);
    res.writeHead(204).end();
  },
};
