// Provider keys and agent logins (P2.3). A key is checked with one read-only call to its provider, then sealed and stored; a key
// that fails the check is never stored. A login is a login file the CLI read from disk and sent once: the Worker never reads a
// user's disk. Nothing returned from here carries a stored secret: the views below have no sealed column in them.
import { z } from "zod";
import { HttpError, invalidRequest } from "./http";
import { principalOf, userObject, type RouteContext } from "./access";
import { keepRunningAdeCredentials } from "./ades";
import { CLOUD_PROVIDERS, PROVIDER_LIST, type ProviderName } from "./drivers";
import type { CheckOutcome } from "./e2b";
import { keyringOf } from "./settings";
import { sealColumn } from "./vault";

// --- Providers: keys for sandbox providers. The accepted names are CLOUD_PROVIDERS (drivers.ts). ---

export type { ProviderName };
export const PROVIDER_NAMES = z.enum(PROVIDER_LIST);

/** A name a person chooses for a key: 1 to 63 lowercase letters, digits or dashes, starting with a letter. */
export const CONNECTION_NAME = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "must be 1 to 63 lowercase letters, digits or dashes, starting with a letter");
export const DEFAULT_CONNECTION_NAME = "default";

const MAX_KEY_LENGTH = 512;

/** The key's own limit: a key longer than this is refused before the provider is asked. */
export const providerKey = z.string().trim().min(1).max(MAX_KEY_LENGTH);

/** A stored key as the API shows it: which provider and name, and when it was last set. Never the key. */
export const providerView = z.object({ provider: PROVIDER_NAMES, name: z.string(), updated_at: z.string() });
export type ProviderView = z.infer<typeof providerView>;

/** Runs the provider's own key check. The key is never logged: a refused or unchecked key is the request's 400 or 502. */
export async function checkKey(provider: ProviderName, key: string): Promise<CheckOutcome> {
  return CLOUD_PROVIDERS[provider].check(key);
}

// --- Subscriptions: agent logins, stored as the login file each agent keeps. The provider name is the one the local API uses
// (anthropic, openai, xai), so the CLI sends the same name in both modes. The schemas mirror src/agents/*/login.ts. ---

export const LOGIN_PROVIDERS = z.enum(["anthropic", "openai", "xai"]);
export type LoginProvider = z.infer<typeof LOGIN_PROVIDERS>;

/** Claude Code's credentials file. The refresh token is what lets a sandbox keep the login current. */
const claudeLogin = z.looseObject({
  claudeAiOauth: z.looseObject({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number().int().positive(),
  }),
});

/** Codex's auth file: an OpenAI API key, or the tokens of a sign-in. Either one is a login. */
const codexLogin = z
  .looseObject({
    OPENAI_API_KEY: z.string().min(1).nullish(),
    tokens: z.looseObject({ access_token: z.string().min(1) }).nullish(),
  })
  .refine((auth) => auth.OPENAI_API_KEY || auth.tokens, "the file holds neither an API key nor tokens");

/** Grok's auth file: one entry per signed-in session, each with its access token and its refresh token. */
const grokSession = z.looseObject({ key: z.string().min(1), refresh_token: z.string().min(1) });
const grokLogin = z.record(z.string().min(1), grokSession).refine((sessions) => Object.keys(sessions).length > 0, "the file holds no session");

const LOGIN_FILES: Record<LoginProvider, z.ZodType> = { anthropic: claudeLogin, openai: codexLogin, xai: grokLogin };

/** Whether `text` is that provider's login file. A login the sandbox wrote back is checked here before it is stored. Never throws. */
export function isLoginFile(provider: LoginProvider, text: string): boolean {
  try {
    return LOGIN_FILES[provider].safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

const MAX_LOGIN_BYTES = 64 * 1024;
const LOGIN_SECONDS = 365 * 24 * 60 * 60;

/** A login is valid JSON, and it is the file that provider's agent keeps. The message names the field, never its value. */
export const subscriptionAdd = z
  .strictObject({ provider: LOGIN_PROVIDERS, credentials: z.string().min(1).max(MAX_LOGIN_BYTES) })
  .superRefine((body, ctx) => {
    let file: unknown;
    try {
      file = JSON.parse(body.credentials);
    } catch {
      ctx.addIssue({ code: "custom", path: ["credentials"], message: "must be a JSON login file" });
      return;
    }
    if (!LOGIN_FILES[body.provider].safeParse(file).success) {
      ctx.addIssue({ code: "custom", path: ["credentials"], message: `is not a ${body.provider} login file` });
    }
  });

export const subscriptionView = z.object({ provider: LOGIN_PROVIDERS, expires_at: z.string(), created_at: z.string() });
export type SubscriptionView = z.infer<typeof subscriptionView>;

// --- Handlers. access.ts has already checked the providers:write scope. Each answers with a value the contract names. ---

/** GET /providers: each saved key, by provider and name. */
export async function listProviders(_input: unknown, ctx: RouteContext): Promise<ProviderView[]> {
  const principal = principalOf(ctx);
  return userObject(ctx.env, principal.user_id).listProviders(principal.user_id);
}

/**
 * POST /providers: checks the key with one read-only call. A refused key is a 422 and a key the provider cannot be asked about is a 502;
 * in both cases nothing is written.
 */
export async function createProvider({ body }: { body: { provider: string; name: string; key?: string; fields?: Record<string, string> } }, ctx: RouteContext): Promise<ProviderView> {
  const principal = principalOf(ctx);
  const provider = PROVIDER_NAMES.parse(body.provider);
  if (body.fields !== undefined || body.key === undefined) throw new HttpError(400, `a ${provider} key is one value: send it as key`);
  const key = providerKey.parse(body.key);
  const outcome = await checkKey(provider, key);
  if (outcome === "refused") throw new HttpError(422, `the ${provider} key was refused; nothing was stored`);
  if (outcome === "unavailable") throw new HttpError(502, `could not check the ${provider} key; nothing was stored`);

  const sealed = sealColumn(keyringOf(ctx.env), key);
  return userObject(ctx.env, principal.user_id).putProvider(principal.user_id, provider, body.name, sealed);
}

/** DELETE /providers/:id?name=: removes one saved key. */
export async function deleteProvider({ params, query }: { params: { id: string }; query: { name: string } }, ctx: RouteContext): Promise<null> {
  const principal = principalOf(ctx);
  const provider = PROVIDER_NAMES.safeParse(params.id);
  if (!provider.success) throw new HttpError(404, "not found");
  const removed = await userObject(ctx.env, principal.user_id).removeProvider(principal.user_id, provider.data, query.name);
  if (!removed) throw new HttpError(404, "not found");
  return null;
}

/** GET /subscriptions: each login still in date. */
export async function listSubscriptions(_input: unknown, ctx: RouteContext): Promise<{ provider: string; expires_at: string }[]> {
  const principal = principalOf(ctx);
  return userObject(ctx.env, principal.user_id).listSubscriptions(principal.user_id);
}

/** POST /subscriptions: stores a login the CLI read from its own disk. The file is validated before anything is sealed. */
export async function createSubscription({ body }: { body: { provider: string; credentials: string } }, ctx: RouteContext): Promise<{ provider: string; expires_at: string }> {
  const principal = principalOf(ctx);
  const checked = subscriptionAdd.safeParse(body);
  if (!checked.success) throw invalidRequest(checked.error);
  const expiresAt = new Date(Date.now() + LOGIN_SECONDS * 1000).toISOString();
  const sealed = sealColumn(keyringOf(ctx.env), checked.data.credentials);
  const user = userObject(ctx.env, principal.user_id);
  const saved = await user.putSubscription(principal.user_id, checked.data.provider, sealed, expiresAt);
  // The new login goes to the running machines with a paired ADE now, as the local server does (src/api/routes.ts). It never throws.
  await keepRunningAdeCredentials(ctx.env, user, principal.user_id);
  return saved;
}
