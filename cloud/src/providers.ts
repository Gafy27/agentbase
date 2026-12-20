// Provider keys and agent logins (P2.3). A key is checked with one read-only call to its provider, then sealed and stored; a key
// that fails the check is never stored. A login is a login file the CLI read from disk and sent once: the Worker never reads a
// user's disk. Nothing returned from here carries a stored secret: the views below have no sealed column in them.
import { z } from "zod";
import { HttpError, jsonBody } from "./http";
import { principalOf, userObject, type RouteContext } from "./access";
import { log } from "./log";
import { loadSettings, vaultKeyring } from "./settings";
import { sealColumn } from "./vault";

// --- Providers: keys for sandbox providers. Only e2b is accepted for now. CHECKS below has one entry per provider, so adding
// a provider to this enum fails the type check until it has a check. ---

export const PROVIDER_NAMES = z.enum(["e2b"]);
export type ProviderName = z.infer<typeof PROVIDER_NAMES>;

/** A name a person chooses for a key: 1 to 63 lowercase letters, digits or dashes, starting with a letter. */
export const CONNECTION_NAME = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "must be 1 to 63 lowercase letters, digits or dashes, starting with a letter");
export const DEFAULT_CONNECTION_NAME = "default";

/** The most a stored key may hold, in characters. */
export const MAX_KEY_LENGTH = 512;

export const providerAdd = z.strictObject({
  provider: PROVIDER_NAMES,
  name: CONNECTION_NAME.default(DEFAULT_CONNECTION_NAME),
  key: z.string().trim().min(1).max(MAX_KEY_LENGTH),
});

export const providerQuery = z.object({ name: CONNECTION_NAME.default(DEFAULT_CONNECTION_NAME) });

/** A stored key as the API shows it: which provider and name, and when it was last set. Never the key. */
export const providerView = z.object({ provider: PROVIDER_NAMES, name: z.string(), updated_at: z.string() });
export type ProviderView = z.infer<typeof providerView>;

export type CheckOutcome = "ok" | "refused" | "unavailable";

const E2B_API = "https://api.e2b.app";
/** E2B's list of sandboxes is an array. Any other 200 body is not E2B, such as a captive portal. */
const e2bSandboxList = z.array(z.looseObject({ sandboxID: z.string() }));

/** One read-only call per provider. It never echoes the key, and a failure is reported as an outcome, not an exception. */
const CHECKS: Record<ProviderName, (key: string) => Promise<CheckOutcome>> = {
  e2b: async (key) => {
    try {
      const res = await fetch(`${E2B_API}/v2/sandboxes?limit=1`, { headers: { "X-API-KEY": key } });
      if (res.status === 401 || res.status === 403) return "refused";
      if (!res.ok) return "unavailable";
      return e2bSandboxList.safeParse(await res.json()).success ? "ok" : "unavailable";
    } catch {
      return "unavailable";
    }
  },
};

/** Runs the provider's check. Only the provider name and the status are logged: the key is never in a log line. */
export async function checkKey(provider: ProviderName, key: string): Promise<CheckOutcome> {
  const outcome = await CHECKS[provider](key);
  if (outcome !== "ok") log("warn", "provider key check did not pass", { provider, outcome });
  return outcome;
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

/** The most a stored login file may hold, in bytes. */
export const MAX_LOGIN_BYTES = 64 * 1024;
const LOGIN_SECONDS = 365 * 24 * 60 * 60;

/** A login is valid JSON, and it is the file that provider's agent keeps. The message names the field, never its value. */
export function loginFileIssue(body: { provider: LoginProvider; credentials: string }, ctx: z.RefinementCtx): void {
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
}

export const subscriptionAdd = z
  .strictObject({ provider: LOGIN_PROVIDERS, credentials: z.string().min(1).max(MAX_LOGIN_BYTES) })
  .superRefine(loginFileIssue);

export const subscriptionView = z.object({ provider: LOGIN_PROVIDERS, expires_at: z.string(), created_at: z.string() });
export type SubscriptionView = z.infer<typeof subscriptionView>;

// --- Handlers. access.ts has already checked the providers:write scope. ---

export function keyringOf(env: RouteContext["env"]) {
  return vaultKeyring(loadSettings(env));
}

export async function listProviders(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  return Response.json({ providers: await userObject(ctx.env, principal.user_id).listProviders(principal.user_id) });
}

/** Checks the key with one read-only call. A refused or unchecked key is answered and nothing is written. */
export async function createProvider(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  const body = await jsonBody(ctx.request, providerAdd);
  const outcome = await checkKey(body.provider, body.key);
  if (outcome === "refused") throw new HttpError(400, `the ${body.provider} key was refused; nothing was stored`);
  if (outcome === "unavailable") throw new HttpError(502, `could not check the ${body.provider} key; nothing was stored`);

  const sealed = sealColumn(keyringOf(ctx.env), body.key);
  const stored = await userObject(ctx.env, principal.user_id).putProvider(principal.user_id, body.provider, body.name, sealed);
  return Response.json(stored, { status: 201 });
}

export async function deleteProvider(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  const provider = PROVIDER_NAMES.safeParse(ctx.params.id);
  if (!provider.success) throw new HttpError(404, "not found");
  const { name } = providerQuery.parse({ name: new URL(ctx.request.url).searchParams.get("name") ?? undefined });
  const removed = await userObject(ctx.env, principal.user_id).removeProvider(principal.user_id, provider.data, name);
  if (!removed) throw new HttpError(404, "not found");
  return Response.json({ deleted: true, provider: provider.data, name });
}

export async function listSubscriptions(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  return Response.json({ subscriptions: await userObject(ctx.env, principal.user_id).listSubscriptions(principal.user_id) });
}

/** Stores a login the CLI read from its own disk. The file is validated before anything is sealed. */
export async function createSubscription(ctx: RouteContext): Promise<Response> {
  const principal = principalOf(ctx);
  const body = await jsonBody(ctx.request, subscriptionAdd);
  const expiresAt = new Date(Date.now() + LOGIN_SECONDS * 1000).toISOString();
  const sealed = sealColumn(keyringOf(ctx.env), body.credentials);
  const stored = await userObject(ctx.env, principal.user_id).putSubscription(principal.user_id, body.provider, sealed, expiresAt);
  return Response.json(stored, { status: 201 });
}
