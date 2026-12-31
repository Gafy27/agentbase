// The cloud server's API tokens (/tokens). Only the Worker serves these routes (the local server's /tokens are its own, named
// tokens: docs/api.md), so they are not in the route table. The shapes are here because the Worker and the desktop app both read them.

import { z } from "zod";

export const TokenScope = z.enum([
  "machines:read",
  "machines:write",
  "sessions:write",
  "providers:write",
  "connections:write",
  "admin",
]);
export type TokenScope = z.infer<typeof TokenScope>;

/** The longest an API token may live, when it has an end at all. */
export const API_TOKEN_MAX_DAYS = 365;

/** POST /tokens. No `expires_in_days` makes a token that does not expire. A scope named twice is held once. */
export const ApiTokenCreate = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .array(TokenScope)
    .min(1)
    .transform((scopes) => [...new Set(scopes)]),
  expires_in_days: z.number().int().min(1).max(API_TOKEN_MAX_DAYS).optional(),
});
export type ApiTokenCreate = z.input<typeof ApiTokenCreate>;

/** One token of GET /tokens. The listing holds sign-in tokens too: `kind` tells them from API tokens. Never a value. */
export const ApiToken = z.object({
  id: z.string(),
  kind: z.enum(["session", "refresh", "api"]),
  name: z.string(),
  scopes: z.array(TokenScope),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
});
export type ApiToken = z.infer<typeof ApiToken>;

export const ApiTokenList = z.object({ tokens: z.array(ApiToken) });

/** The reply of POST /tokens: the token's entry and its value, which no other reply ever holds. */
export const CreatedApiToken = ApiToken.extend({ token: z.string().min(1) });
export type CreatedApiToken = z.infer<typeof CreatedApiToken>;
