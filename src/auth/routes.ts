// The login page and the CLI handoff (P1.4 D5). The browser fills in the form; on success it goes back to the CLI's
// localhost callback with a one-time code. The CLI trades the code for a token (POST /token) and revokes it on logout.
// These routes need no bearer token, so server.ts dispatches them before it checks one.

import type { IncomingMessage, ServerResponse } from "node:http";
import { json, text } from "node:stream/consumers";
import { z } from "zod";
import type { Db } from "../storage/store.ts";
import { AuthError, Handoff, exchangeCode, issueCode, login, logout, signup } from "./auth.ts";

interface Ctx { db: Db; req: IncomingMessage; res: ServerResponse; url: URL; ip: string }
type HandoffFields = z.infer<typeof Handoff>;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function loginPage(res: ServerResponse, status: number, handoff: HandoffFields, message: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(`<!doctype html>
<meta charset="utf-8">
<title>Log in</title>
<form method="post" action="/login">
  <p>${esc(message)}</p>
  <input type="hidden" name="redirect" value="${esc(handoff.redirect)}">
  <input type="hidden" name="state" value="${esc(handoff.state)}">
  <label>Email <input name="email" type="email" required autocomplete="username"></label>
  <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
  <label>Invite code (to create an account with one) <input name="invite" autocomplete="off"></label>
  <button>Log in</button>
  <button formaction="/signup">Create account</button>
</form>`);
}

/** Runs one form post. On success the browser is sent to the callback with the code; on failure the page is shown again. */
const enter = (attempt: (form: Record<string, string>) => Promise<string>) => async ({ db, req, res }: Ctx) => {
  const form = Object.fromEntries(new URLSearchParams(await text(req)));
  const handoff = Handoff.parse(form);
  try {
    const code = await issueCode(db, await attempt(form));
    const back = new URL(handoff.redirect);
    back.searchParams.set("code", code);
    back.searchParams.set("state", handoff.state);
    res.writeHead(302, { location: back.href }).end();
  } catch (err) {
    if (err instanceof AuthError) return loginPage(res, 401, handoff, err.message);
    if (err instanceof z.ZodError) return loginPage(res, 400, handoff, err.issues[0]!.message);
    throw err;
  }
};

export const authRoutes: Record<string, (c: Ctx) => Promise<void>> = {
  "GET /login": async ({ res, url }) => loginPage(res, 200, Handoff.parse(Object.fromEntries(url.searchParams)), ""),
  "POST /login": (c) => enter((form) => login(c.db, form, c.ip))(c),
  "POST /signup": (c) => enter((form) => signup(c.db, form))(c),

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
