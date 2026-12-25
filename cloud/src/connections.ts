// Git connections (P2.5): GitHub, GitLab and Bitbucket as the local server has them. A connection holds a sealed token (and a sealed
// refresh token beside it for a GitHub device sign-in), plus its details as JSON. Views never carry a sealed value: the list selects
// only the columns a view has.
//
// Two ways to connect. A pasted key (POST /connections) is stored at once. A GitHub device sign-in (POST /connections/:id/sign-in, then
// GET /connections/sign-ins/:id until it answers) keeps its device code in the User object's sign_ins table, sealed like any credential,
// so it survives the object going to sleep. Each read of a sign-in asks GitHub at most once per interval GitHub set.
//
// Not here: GitHub App installation tokens (src/connectors/github/app.ts), and renewing a device sign-in's token before it ends. Turns
// (P4.1) write each connection's token into the sandbox as it is; renewal is a later phase.

import { z } from "zod";
import { HttpError } from "./http";
import { CONNECTOR_FIELDS } from "../../src/connectors/fields.ts";
import type { Connection as ConnectionView, Connector as ConnectorView, ConnectionSaved, SignInPoll as SignInAnswer, SignInStarted } from "../../src/contract/connections.ts";
import { principalOf, userObject, type RouteContext } from "./access";
import { keyringOf, loadSettings } from "./settings";
import { keepRunningAdeCredentials } from "./ades";
import { openColumn, sealColumn, type Keyring, type SealedColumn } from "./vault";

// --- Limits and protocol constants. Checked by zod once, at load. ---

export const LIMITS = z
  .object({
    /** One call to a forge, in seconds. */
    callSeconds: z.number().int().positive(),
    /** How long a device sign-in may wait for its approval, in seconds. GitHub's own code may last longer; this is the shorter one. */
    signInSeconds: z.number().int().positive(),
    /** Added to the poll interval when a forge says slow_down without giving its own. */
    slowDownSeconds: z.number().int().positive(),
    maxKeyLength: z.number().int().positive(),
    maxNameLength: z.number().int().positive(),
  })
  .parse({ callSeconds: 10, signInSeconds: 10 * 60, slowDownSeconds: 5, maxKeyLength: 512, maxNameLength: 100 });

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const USER_AGENT = "agentbase";

// --- Forges: the three connectors. Each default is parsed here, so a bad entry fails at load, not in a request. ---

export const ForgeName = z.enum(["github", "gitlab", "bitbucket"]);
export type ForgeName = z.infer<typeof ForgeName>;

const Forge = z.strictObject({
  /** The public site. A connection to it is stored under `publicAccount` when that is set, else under the site's host. */
  base: z.url({ protocol: /^https$/ }),
  publicAccount: z.string().nullable(),
  /** Takes a username as well as the key (Bitbucket Data Center). */
  username: z.boolean(),
  /** Can sign in with GitHub's device flow through a GitHub App, with no key pasted. */
  signIn: z.boolean(),
  /** The user name git sends with the token over HTTPS. Null: the connection's own username (Bitbucket Data Center). */
  httpsUser: z.string().min(1).nullable(),
});
export type Forge = z.infer<typeof Forge>;

const FORGES = z.record(ForgeName, Forge).parse({
  github: { base: "https://github.com", publicAccount: "", username: false, signIn: true, httpsUser: "x-access-token" },
  gitlab: { base: "https://gitlab.com", publicAccount: null, username: false, signIn: false, httpsUser: "oauth2" },
  bitbucket: { base: "https://bitbucket.org", publicAccount: "", username: true, signIn: false, httpsUser: null },
});

/** What git needs to send a connection's token: the forge's user name, or the one the connection stores. */
export function gitUserOf(connector: ForgeName, details: ForgeDetails): string | null {
  return FORGES[connector].httpsUser ?? details.username ?? null;
}

const stripSlashes = (text: string): string => text.replace(/\/+$/, "");
const noUserinfo = (text: string): boolean => {
  const url = new URL(text);
  return url.username === "" && url.password === "";
};

/** An https address a person gives (a self-managed forge). It carries no user name or password, and has no trailing slash. */
export const ForgeUrl = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .refine(noUserinfo, "must not carry a user name or password")
  .transform(stripSlashes);

/** An optional field that an empty string leaves out, as the local server does. */
const optionalText = <T extends z.ZodType>(schema: T) => z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

/** The details a connection stores: its provider, base URL, and for a sign-in the App's Client ID and the login it signed in as. */
export const ForgeDetails = z.strictObject({
  provider: ForgeName,
  base_url: z.url(),
  username: z.string().min(1).optional(),
  app: z.strictObject({ client_id: z.string().min(1), login: z.string().min(1) }).optional(),
});
export type ForgeDetails = z.infer<typeof ForgeDetails>;

/** A connection a forge call may use: its sealed token, the key that sealed it, and the sign-in's renewal (a sealed refresh token), if it has one. */
export interface UsableConnection {
  id: string;
  account: string;
  sealed: Uint8Array;
  sealed_key_id: string | null;
  details: string | null;
  expires_at: string | null;
  renewal: Uint8Array | null;
  renewal_key_id: string | null;
}

/** The account a connection is stored under. The public site keeps `publicAccount` (so a reconnect replaces it), else the host. */
export function accountOf(connector: ForgeName, base: string): string {
  const forge = FORGES[connector];
  return base === forge.base && forge.publicAccount !== null ? forge.publicAccount : new URL(base).host;
}

// --- Bodies. Errors name the fields that failed, never their values (http.ts). ---

const MAX_KEY = LIMITS.maxKeyLength;

export const ConnectionAdd = z
  .strictObject({
    connector: ForgeName,
    key: z.string().trim().min(1).max(MAX_KEY),
    base_url: optionalText(ForgeUrl),
    username: optionalText(z.string().min(1).max(LIMITS.maxNameLength)),
  })
  .superRefine((body, ctx) => {
    if (body.username !== undefined && !FORGES[body.connector].username) {
      ctx.addIssue({ code: "custom", path: ["username"], message: "is not taken by this connector" });
    }
  });

export const SignInStart = z.strictObject({
  base_url: optionalText(ForgeUrl),
  client_id: optionalText(z.string().min(1).max(LIMITS.maxNameLength)),
});

// --- Stored rows and views. ---

/** A connection row as the User object reads it: no sealed column is selected. */
export const connectionRow = z.object({
  id: z.string(),
  connector: ForgeName,
  account: z.string(),
  details: z.string().nullable(),
  access: z.enum(["read", "write"]),
  broken: z.string().nullable(),
  expires_at: z.string().nullable(),
  created_at: z.string(),
});
export type ConnectionRow = z.infer<typeof connectionRow>;

/** A connection as the API shows it, typed by the contract. Never a token, and never where it was sealed: the fields are picked here. */
export function viewOf(row: ConnectionRow): ConnectionView {
  const details = ForgeDetails.safeParse(row.details ? JSON.parse(row.details) : null);
  const signedInAs = details.success ? details.data.app?.login : undefined;
  return {
    id: row.id,
    connector: row.connector,
    account: row.account,
    access: row.access,
    broken: row.broken,
    expires_at: row.expires_at,
    created_at: row.created_at,
    ...(signedInAs ? { signed_in_as: signedInAs } : {}),
  };
}

/** What the User object writes for a new or replaced connection. The sealed values are opened only by the Worker. */
export interface NewConnection {
  connector: ForgeName;
  account: string;
  details: ForgeDetails;
  sealed: SealedColumn;
  expires_at: string | null;
  renewal: SealedColumn | null;
}

/** A device sign-in in progress, as the User object reads it. The device code is sealed under device_key_id. */
export const PendingSignInRow = z.object({
  id: z.string(),
  connector: ForgeName,
  base_url: z.url(),
  client_id: z.string().min(1),
  device_code: z.instanceof(Uint8Array),
  device_key_id: z.string(),
  interval_seconds: z.number().int().positive(),
  next_at: z.string(),
  expires_at: z.string(),
});
export type PendingSignIn = z.infer<typeof PendingSignInRow>;

/** A device sign-in to start: the same row, with its device code sealed and not yet split into bytes and key id. */
export interface NewSignIn extends Omit<PendingSignIn, "device_code" | "device_key_id"> {
  device_code: SealedColumn;
}

// --- GitHub's device flow. Answers come from GitHub's own shapes, parsed with zod. ---

const OAuthError = z.looseObject({ error: z.string(), error_description: z.string().optional(), interval: z.number().int().positive().optional() });
const DeviceCode = z.looseObject({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
});
const Grant = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(),
});
const GitHubUser = z.looseObject({ login: z.string().min(1) });

/** A form POST to a forge's OAuth endpoint, answered as JSON. A network failure is a 502 the person can retry. */
async function post(url: string, form: Record<string, string>): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(LIMITS.callSeconds * 1000),
    });
  } catch {
    throw new HttpError(502, "could not reach GitHub; try again");
  }
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** The message for a start or poll GitHub refused, from its error code. The person can act on each one. */
function refusal(clientId: string, status: number, body: unknown): HttpError {
  const error = OAuthError.safeParse(body);
  const code = error.success ? error.data.error : "";
  if (code === "device_flow_disabled") {
    return new HttpError(400, "the GitHub App does not allow device sign-in: turn on Enable Device Flow in the App's settings");
  }
  if (code === "incorrect_client_credentials" || status === 404) {
    return new HttpError(400, `GitHub has no App with Client ID ${clientId}: copy the Client ID from the App's settings page`);
  }
  const said = error.success ? (error.data.error_description ?? error.data.error) : `HTTP ${status}`;
  return new HttpError(400, `GitHub refused the sign-in: ${said}`);
}

/** The REST API of a GitHub base URL: api.github.com for the public site, `<base>/api/v3` for Enterprise Server. */
const githubApi = (base: string): string => (base === FORGES.github.base ? "https://api.github.com" : `${base}/api/v3`);

async function githubLogin(base: string, token: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${githubApi(base)}/user`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(LIMITS.callSeconds * 1000),
    });
  } catch {
    throw new HttpError(502, "could not reach GitHub; try again");
  }
  if (!res.ok) throw new HttpError(400, `GitHub did not name the signed-in account (HTTP ${res.status})`);
  const user = GitHubUser.safeParse(await res.json());
  if (!user.success) throw new HttpError(502, "GitHub named no account; try again");
  return user.data.login;
}

const iso = (ms: number): string => new Date(ms).toISOString();

// --- Handlers. access.ts has already checked the connections:write scope. ---

/** The connectors a client can connect, with the fields each takes (src/connectors/fields.ts, the list the local host shows). The GitHub App's Client ID is shown when it is configured. */
export async function listConnectors(_input: unknown, ctx: RouteContext): Promise<ConnectorView[]> {
  const settings = loadSettings(ctx.env);
  return ForgeName.options.map((name) => {
    const forge = FORGES[name];
    return {
      name,
      connect: "secret",
      fields: CONNECTOR_FIELDS[name],
      git: true,
      ...(forge.signIn ? { sign_in: { kind: "github-app" as const, app_client_id: settings.GITHUB_APP_CLIENT_ID ?? null, install_url: `https://github.com/apps/${settings.GITHUB_APP_SLUG}/installations/new` } } : {}),
    };
  });
}

/** GET /connections: each saved connection, never its key. */
export async function listConnections(_input: unknown, ctx: RouteContext): Promise<ConnectionView[]> {
  const principal = principalOf(ctx);
  const rows = await userObject(ctx.env, principal.user_id).listConnections(principal.user_id);
  return rows.map(viewOf);
}

/** POST /connections: stores a pasted key, sealed, under its connector's account. A reconnect to the same account replaces the key. */
export async function createConnection({ body: raw }: { body: unknown }, ctx: RouteContext): Promise<ConnectionSaved> {
  const principal = principalOf(ctx);
  const body = ConnectionAdd.parse(raw);
  const base = body.base_url ?? FORGES[body.connector].base;
  const account = accountOf(body.connector, base);
  const details = ForgeDetails.parse({
    provider: body.connector,
    base_url: base,
    ...(body.username !== undefined ? { username: body.username } : {}),
  });
  const user = userObject(ctx.env, principal.user_id);
  const id = await user.saveConnection(principal.user_id, {
    connector: body.connector,
    account,
    details,
    sealed: sealColumn(keyringOf(ctx.env), body.key),
    expires_at: null,
    renewal: null,
  });
  // A forge token reaches the paired ADE agents now, not at the next session (keepRunningAdeCredentials). It never throws.
  await keepRunningAdeCredentials(ctx.env, user, principal.user_id);
  return { id, connector: body.connector, account };
}

/** DELETE /connections/:id: removes one saved connection. */
export async function deleteConnection({ params }: { params: { id: string } }, ctx: RouteContext): Promise<null> {
  const principal = principalOf(ctx);
  const removed = await userObject(ctx.env, principal.user_id).removeConnection(principal.user_id, params.id);
  if (!removed) throw new HttpError(404, "not found");
  return null;
}

/** The connector named in the path, if it signs in with no key pasted. Anything else is a 404, as the local server answers. */
function signInForge(name: string): Forge & { name: ForgeName } {
  const parsed = ForgeName.safeParse(name);
  if (!parsed.success || !FORGES[parsed.data].signIn) {
    throw new HttpError(404, `no connector named ${name} signs in without a key`);
  }
  return { ...FORGES[parsed.data], name: parsed.data };
}

/** Starts a device sign-in: GitHub gives the code the person types at its verification page. The device code is sealed and kept. */
export async function startSignIn({ params, body }: { params: { id: string }; body: unknown }, ctx: RouteContext): Promise<SignInStarted> {
  const principal = principalOf(ctx);
  const forge = signInForge(params.id);
  const start = SignInStart.parse(body);
  const settings = loadSettings(ctx.env);
  const clientId = start.client_id ?? settings.GITHUB_APP_CLIENT_ID;
  if (!clientId) throw new HttpError(409, "name the GitHub App's Client ID, or set GITHUB_APP_CLIENT_ID");

  const base = start.base_url ?? forge.base;
  const answer = await post(`${base}/login/device/code`, { client_id: clientId });
  const code = DeviceCode.safeParse(answer.body);
  if (answer.status !== 200 || !code.success) throw refusal(clientId, answer.status, answer.body);

  const now = Date.now();
  const expiresIn = Math.min(code.data.expires_in, LIMITS.signInSeconds);
  const id = crypto.randomUUID();
  const sign: NewSignIn = {
    id,
    connector: forge.name,
    base_url: base,
    client_id: clientId,
    device_code: sealColumn(keyringOf(ctx.env), code.data.device_code),
    interval_seconds: code.data.interval,
    next_at: iso(now),
    expires_at: iso(now + expiresIn * 1000),
  };
  await userObject(ctx.env, principal.user_id).addPendingSignIn(principal.user_id, sign);
  return { flow: id, user_code: code.data.user_code, verification_uri: code.data.verification_uri, expires_in: expiresIn, interval: code.data.interval };
}

/**
 * Reads a sign-in and, when GitHub is due to be asked, asks it once. Approved: the connection is stored and the sign-in ends.
 * Pending, slow down, denied and expired each answer with the state, and the three that end the sign-in remove it.
 */
export async function readSignIn({ params }: { params: { id: string } }, ctx: RouteContext): Promise<SignInAnswer> {
  const principal = principalOf(ctx);
  const user = userObject(ctx.env, principal.user_id);
  const id = params.id;
  const flow = await user.pendingSignIn(principal.user_id, id);
  if (!flow) throw new HttpError(404, "no sign-in by that id: start it again");

  const now = Date.now();
  if (now >= Date.parse(flow.expires_at)) {
    await user.removePendingSignIn(principal.user_id, id);
    return { state: "expired" };
  }
  if (now < Date.parse(flow.next_at)) return { state: "pending", interval: flow.interval_seconds };

  const keyring: Keyring = keyringOf(ctx.env);
  const deviceCode = openColumn(keyring, flow.device_code, flow.device_key_id);
  const answer = await post(`${flow.base_url}/login/oauth/access_token`, {
    client_id: flow.client_id,
    device_code: deviceCode,
    grant_type: DEVICE_GRANT,
  });

  const grant = Grant.safeParse(answer.body);
  if (answer.status === 200 && grant.success) return connectSignIn(ctx, flow, grant.data, keyring, now);

  const told = OAuthError.safeParse(answer.body);
  const code = told.success ? told.data.error : "";
  if (code === "authorization_pending") {
    return pendingAt(user, principal.user_id, id, flow.interval_seconds, now);
  }
  if (code === "slow_down") {
    const interval = told.success && told.data.interval ? told.data.interval : flow.interval_seconds + LIMITS.slowDownSeconds;
    return pendingAt(user, principal.user_id, id, interval, now);
  }
  await user.removePendingSignIn(principal.user_id, id);
  if (code === "expired_token") return { state: "expired" };
  if (code === "access_denied") return { state: "denied" };
  throw refusal(flow.client_id, answer.status, answer.body);
}

/** Records when GitHub may next be asked, and answers pending. */
async function pendingAt(user: ReturnType<typeof userObject>, userId: string, id: string, intervalSeconds: number, now: number): Promise<SignInAnswer> {
  await user.setPendingWait(userId, id, iso(now + intervalSeconds * 1000), intervalSeconds);
  return { state: "pending", interval: intervalSeconds };
}

/** A granted sign-in: GitHub's login is read with the new token, then the connection is stored and the sign-in ends. */
async function connectSignIn(
  ctx: RouteContext,
  flow: PendingSignIn,
  grant: z.infer<typeof Grant>,
  keyring: Keyring,
  now: number,
): Promise<SignInAnswer> {
  const principal = principalOf(ctx);
  const login = await githubLogin(flow.base_url, grant.access_token);
  const user = userObject(ctx.env, principal.user_id);
  const id = await user.saveConnection(principal.user_id, {
    connector: flow.connector,
    account: accountOf(flow.connector, flow.base_url),
    details: ForgeDetails.parse({
      provider: flow.connector,
      base_url: flow.base_url,
      app: { client_id: flow.client_id, login },
    }),
    sealed: sealColumn(keyring, grant.access_token),
    expires_at: grant.expires_in === undefined ? null : iso(now + grant.expires_in * 1000),
    renewal: grant.refresh_token ? sealColumn(keyring, grant.refresh_token) : null,
  });
  await user.removePendingSignIn(principal.user_id, flow.id);
  await keepRunningAdeCredentials(ctx.env, user, principal.user_id);
  return { state: "connected", id, connector: flow.connector, login };
}
