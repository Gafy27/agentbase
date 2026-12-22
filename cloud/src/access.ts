// Who may call a route. The Worker checks a token's kind and scope here, before any handler runs. A missing, wrong, expired,
// revoked or refresh-kind token is the same 401. Only a valid token that lacks the scope gets 403, and the body names the scope.
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { HttpError } from "./http";
import { loadSettings } from "./settings";
import { SCOPES, parseToken, type Principal } from "./tokens";
import type { Env } from "./env";

/** Each route declares its rule. A route without one does not parse, so it cannot be added unguarded. */
export const authRule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("public") }),
  z.object({ kind: z.literal("refresh") }),
  z.object({ kind: z.literal("session") }),
  z.object({ kind: z.literal("scope"), scope: SCOPES }),
  // The operator's key (OPERATOR_KEY), not a user's token. Used by the restore and backup-now routes (P6.3).
  z.object({ kind: z.literal("operator") }),
]);
export type AuthRule = z.infer<typeof authRule>;

/** The verified caller. principal is null only on /auth/refresh, which spends the token itself rather than verifying it. */
export interface Caller {
  token: string;
  userId: string;
  principal: Principal | null;
}

export interface RouteContext {
  request: Request;
  env: Env;
  params: Record<string, string>;
  caller: Caller | null;
}

export function userObject(env: Env, userId: string) {
  return env.USER.get(env.USER.idFromName(userId));
}

/** The User object's stub, for handlers that take it as an argument. */
export type UserStub = ReturnType<typeof userObject>;

export function unauthorized(): HttpError {
  return new HttpError(401, "unauthorized");
}

export function bearer(request: Request): string | null {
  const match = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "");
  return match ? match[1] : null;
}

/** Compares a presented secret with the expected one in constant time. A missing secret never matches. */
function sameSecret(presented: string | null, expected: string): boolean {
  if (presented === null) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Null for a public route. Throws 401 or 403 for a caller that may not proceed. */
export async function authorize(rule: AuthRule, request: Request, env: Env): Promise<Caller | null> {
  if (rule.kind === "public") return null;
  // Every protected route needs the settings, so a missing or bad one is a named 500 here, before any User object is woken.
  const settings = loadSettings(env);

  if (rule.kind === "operator") {
    if (!settings.OPERATOR_KEY || !sameSecret(bearer(request), settings.OPERATOR_KEY)) throw unauthorized();
    return null;
  }

  const token = bearer(request);
  const parsed = token ? parseToken(token) : null;
  if (!token || !parsed) throw unauthorized();

  if (rule.kind === "refresh") {
    if (parsed.kind !== "refresh") throw unauthorized();
    return { token, userId: parsed.userId, principal: null };
  }

  const principal = await userObject(env, parsed.userId).verify(token);
  if (!principal || principal.kind === "refresh") throw unauthorized();
  if (rule.kind === "session") {
    if (principal.kind !== "session") throw unauthorized();
  } else if (!principal.scopes.includes(rule.scope)) {
    throw new HttpError(403, "missing scope", { scope: rule.scope });
  }
  return { token, userId: parsed.userId, principal };
}

/** The principal a scope route runs with. A scope route always has one, so a missing one is a bug, not a client error. */
export function principalOf(ctx: RouteContext): Principal {
  const principal = ctx.caller?.principal;
  if (!principal) throw new Error("route expects a principal");
  return principal;
}

export function callerOf(ctx: RouteContext): Caller {
  if (!ctx.caller) throw new Error("route expects a caller");
  return ctx.caller;
}
