// Scoped handlers: tokens. access.ts has already checked the caller's scope before any of these runs. Machines are in machines.ts.
import { z } from "zod";
import { HttpError, jsonBody, quotaExceeded } from "./http";
import { principalOf, userObject, type RouteContext } from "./access";
import { loadSettings } from "./settings";
import { API_MAX_DAYS, SCOPES } from "./tokens";

const createTokenBody = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .array(SCOPES)
    .min(1)
    .transform((scopes) => [...new Set(scopes)]),
  expires_in_days: z.number().int().min(1).max(API_MAX_DAYS).optional(),
});

export async function listTokens(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  return Response.json({ tokens: await userObject(ctx.env, principal.user_id).listTokens(principal.user_id) });
}

/** Creates an API token. The creator can grant only scopes it holds, so a token never outgrows the one that made it. */
export async function createToken(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  const body = await jsonBody(ctx.request, createTokenBody);
  const notHeld = body.scopes.find((scope) => !principal.scopes.includes(scope));
  if (notHeld) throw new HttpError(403, "cannot grant a scope you do not hold", { scope: notHeld });

  const limit = loadSettings(ctx.env).QUOTA_API_TOKENS;
  const created = await userObject(ctx.env, principal.user_id).createApiToken(
    principal.user_id,
    { name: body.name, scopes: body.scopes, expiresInDays: body.expires_in_days },
    limit,
  );
  if (!created) throw quotaExceeded("api_tokens", limit);
  return Response.json({ ...created.view, token: created.token }, { status: 201 });
}

export async function revokeToken(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  const id = ctx.params.id;
  const revoked = await userObject(ctx.env, principal.user_id).revokeToken(principal.user_id, id);
  if (!revoked) throw new HttpError(404, "not found");
  return Response.json({ revoked: true, id });
}

