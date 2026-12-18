// Signing in to GitHub with a GitHub App, with no key pasted (docs/connectors.md "Sign in with a GitHub App"). GitHub's device flow: the
// person opens GitHub, types the code they are shown and approves the App, and the server gets a user token for them (ghu_, eight hours)
// and a refresh token (ghr_, six months) that renews it. Only the App's Client ID is used. The device flow takes no client secret, and
// the App's private key is never needed, so a desktop install holds nothing of the App's. A user token can do what both the App's
// permissions and the person allow, and only on the repositories the App is installed on.
//
// The user token is sealed in the connection's `sealed`, as a pasted token is, so everything that opens a forge token works unchanged.
// The refresh token is sealed in `renewal`, and `expires_at` says when the user token ends. A renewal is serialized per connection, and
// its result is written back only while the stored token is still the one it started from. GitHub ends the old user token and the old
// refresh token as soon as it issues new ones, so every renewal is announced (`onGitHubRenewal`) and the server's keeper gives the new
// token to the running sandboxes (src/connectors/github/keep.ts). A refresh token GitHub refuses marks the connection broken: the person
// signs in again.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Protocol } from "../../config.ts";
import { open, seal } from "../../credentials/vault.ts";
import { runtimeConfig } from "../../runtime.ts";
import {
  breakToolConnection, ConflictError, NotFoundError, renewableToolConnection, renewableToolConnections, renewToolConnection,
  saveToolConnection, type Db,
} from "../../storage/store.ts";
import { UserUrl } from "../url.ts";
import { forgeDetails, forgeHost } from "../git/provider.ts";
import { GITHUB_DEFAULT_BASE, githubApiBase } from "../git/github.ts";

const CONNECTOR = "github";

const { grantType: DEVICE_GRANT, slowDownSeconds: SLOW_DOWN_SECONDS } = Protocol.githubDeviceFlow;
/** Answers to a renewal that mean the refresh token will never work again, so the connection is broken. Anything else is tried again. */
const ENDED = new Set(["bad_refresh_token", "incorrect_client_credentials", "unauthorized_client", "invalid_grant"]);

/** How a sign-in calls GitHub. Tests pass their own fetch and clock. */
export interface GitHubCalls {
  fetch?: typeof fetch;
  now?: () => number;
}

/** GitHub refused the sign-in for a reason the person can fix: a wrong Client ID, device flow turned off, a refused renewal. */
export class SignInRefusedError extends Error {}

const OAuthError = z.looseObject({ error: z.string(), error_description: z.string().optional(), interval: z.number().int().positive().optional() });
const DeviceCode = z.looseObject({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
});
/** A token answer. expires_in and refresh_token are absent when the App has "Expire user authorization tokens" turned off. */
const Grant = z.looseObject({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(),
});
type Grant = z.output<typeof Grant>;

/** What the server keeps of a device sign-in while the person approves it. The device code never leaves the server. */
interface Flow { user: string; base: string; clientId: string; deviceCode: string; expiresAt: number; intervalMs: number; nextAt: number }

export type DevicePoll =
  | { state: "pending"; interval: number }
  | { state: "denied" }
  | { state: "expired" }
  | { state: "connected"; id: string; connector: typeof CONNECTOR; login: string };

type Renewed = (user: string, connection: string) => void;
const listeners = new Set<Renewed>();

/** Calls `listener` after each renewal is written, with the user and the connection. Returns the call that stops it. */
export function onGitHubRenewal(listener: Renewed): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const settings = () => runtimeConfig().github;

/** A form POST to GitHub's OAuth endpoints, answered as JSON. A network failure or a timeout is thrown as it is. */
async function post(url: string, form: Record<string, string>, calls: GitHubCalls): Promise<{ status: number; body: unknown }> {
  const res = await (calls.fetch ?? fetch)(url, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "agentbase" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(settings().callSeconds * 1000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** What a refused start or poll tells the person, from GitHub's error code. */
function refusal(clientId: string, status: number, body: unknown): SignInRefusedError {
  const error = OAuthError.safeParse(body);
  const code = error.success ? error.data.error : "";
  if (code === "device_flow_disabled") {
    return new SignInRefusedError("the GitHub App does not allow device sign-in: turn on Enable Device Flow in the App's settings");
  }
  if (code === "incorrect_client_credentials" || status === 404) {
    return new SignInRefusedError(`GitHub has no App with Client ID ${clientId}: copy the Client ID from the App's settings page`);
  }
  const said = error.success ? error.data.error_description ?? error.data.error : `HTTP ${status}`;
  return new SignInRefusedError(`GitHub refused the sign-in: ${said}`);
}

/** A sign-in's base URL: github.com, or the GitHub Enterprise Server the person names. */
const baseOf = (given?: string): string => (given ? UserUrl.parse(given) : GITHUB_DEFAULT_BASE).replace(/\/+$/, "");

/** The account a GitHub connection is stored under: "" for github.com, as a pasted token is, so a sign-in replaces it; else the host. */
const accountOf = (base: string): string => (base === GITHUB_DEFAULT_BASE ? "" : forgeHost(base));

const expiryOf = (grant: Grant, now: number): string | null =>
  grant.expires_in === undefined ? null : new Date(now + grant.expires_in * 1000).toISOString();

/** The login a user token signs in as. */
async function loginOf(base: string, token: string, calls: GitHubCalls): Promise<string> {
  const res = await (calls.fetch ?? fetch)(`${githubApiBase(base)}/user`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "agentbase" },
    signal: AbortSignal.timeout(settings().callSeconds * 1000),
  });
  if (!res.ok) throw new SignInRefusedError(`GitHub did not name the signed-in account (HTTP ${res.status})`);
  return z.looseObject({ login: z.string().min(1) }).parse(await res.json()).login;
}

/** The device sign-ins in progress, by flow id. One per server. */
export class DeviceSignIns {
  private readonly flows = new Map<string, Flow>();
  private readonly calls: GitHubCalls;
  constructor(calls: GitHubCalls = {}) {
    this.calls = calls;
  }

  private now(): number {
    return (this.calls.now ?? Date.now)();
  }

  private prune(): void {
    const now = this.now();
    for (const [id, flow] of this.flows) if (flow.expiresAt <= now) this.flows.delete(id);
  }

  /**
   * Starts a sign-in: GitHub gives a code for the person to type at its verification page. `client_id` is the App's (config
   * github.appClientId when absent); `base_url` a GitHub Enterprise Server (github.com when absent).
   */
  async start(user: string, given: { client_id?: string; base_url?: string }) {
    this.prune();
    const clientId = given.client_id ?? settings().appClientId;
    if (!clientId) throw new ConflictError("name the GitHub App's Client ID, or set github.appClientId in config.json (docs/connectors.md)");
    const base = baseOf(given.base_url);
    const { status, body } = await post(`${base}/login/device/code`, { client_id: clientId }, this.calls);
    const code = DeviceCode.safeParse(body);
    if (status !== 200 || !code.success) throw refusal(clientId, status, body);
    const now = this.now();
    const flow = randomUUID();
    this.flows.set(flow, {
      user, base, clientId, deviceCode: code.data.device_code,
      expiresAt: now + code.data.expires_in * 1000, intervalMs: code.data.interval * 1000, nextAt: now,
    });
    return {
      flow,
      user_code: code.data.user_code,
      verification_uri: code.data.verification_uri,
      expires_in: code.data.expires_in,
      interval: code.data.interval,
    };
  }

  /**
   * Asks GitHub once whether the person approved. GitHub is asked no more often than the interval it set; a poll sooner answers pending.
   * Approved: the connection is saved (a token connection to the same GitHub is replaced) and its id returned.
   */
  async poll(db: Db, secret: Buffer, user: string, id: string): Promise<DevicePoll> {
    this.prune();
    const flow = this.flows.get(id);
    if (!flow || flow.user !== user) throw new NotFoundError("no GitHub sign-in by that id: start it again");
    const now = this.now();
    if (now < flow.nextAt) return { state: "pending", interval: flow.intervalMs / 1000 };
    const { status, body } = await post(`${flow.base}/login/oauth/access_token`,
      { client_id: flow.clientId, device_code: flow.deviceCode, grant_type: DEVICE_GRANT }, this.calls);
    const grant = Grant.safeParse(body);
    if (status === 200 && grant.success) {
      this.flows.delete(id);
      return { state: "connected", ...(await this.save(db, secret, user, flow, grant.data, now)) };
    }
    const error = OAuthError.safeParse(body);
    const told = error.success ? error.data : null;
    switch (told?.error) {
      case "authorization_pending":
        flow.nextAt = now + flow.intervalMs;
        return { state: "pending", interval: flow.intervalMs / 1000 };
      case "slow_down":
        flow.intervalMs = (told?.interval ?? flow.intervalMs / 1000 + SLOW_DOWN_SECONDS) * 1000;
        flow.nextAt = now + flow.intervalMs;
        return { state: "pending", interval: flow.intervalMs / 1000 };
      case "expired_token":
        this.flows.delete(id);
        return { state: "expired" };
      case "access_denied":
        this.flows.delete(id);
        return { state: "denied" };
      default:
        this.flows.delete(id);
        throw refusal(flow.clientId, status, body);
    }
  }

  private async save(db: Db, secret: Buffer, user: string, flow: Flow, grant: Grant, now: number) {
    const login = await loginOf(flow.base, grant.access_token, this.calls);
    const id = saveToolConnection(db, user, {
      connector: CONNECTOR,
      account: accountOf(flow.base),
      sealed: seal(secret, grant.access_token),
      details: { provider: CONNECTOR, base_url: flow.base, app: { client_id: flow.clientId, login } },
      expires_at: expiryOf(grant, now) ?? undefined,
      renewal: grant.refresh_token ? seal(secret, grant.refresh_token) : undefined,
    });
    return { id, connector: CONNECTOR, login } as const;
  }
}

/** One renewal at a time per connection in this process; a second caller waits for the first one's result. */
const inFlight = new Map<string, Promise<string | null>>();

/**
 * Renews the user's GitHub sign-ins whose token ends within github.renewMarginMinutes. Returns a line for each one that could not be
 * renewed, for a launch to show. A refused refresh token marks its connection broken; a failed call leaves it as it is, so the next
 * caller tries again while the token still works.
 */
export async function renewGitHubSignIns(db: Db, secret: Buffer, user: string, calls: GitHubCalls = {}): Promise<string[]> {
  const now = (calls.now ?? Date.now)();
  const before = new Date(now + settings().renewMarginMinutes * 60_000).toISOString();
  const notices: string[] = [];
  for (const row of renewableToolConnections(db, user, CONNECTOR, before)) {
    const key = `${user}:${row.id}`;
    let running = inFlight.get(key);
    if (!running) {
      running = renewOne(db, secret, user, row.id, calls).finally(() => inFlight.delete(key));
      inFlight.set(key, running);
    }
    const notice = await running;
    if (notice) notices.push(notice);
  }
  return notices;
}

/** Renews one sign-in. Returns null when it is renewed (or no longer needs it), else what went wrong. */
async function renewOne(db: Db, secret: Buffer, user: string, id: string, calls: GitHubCalls): Promise<string | null> {
  // Read again: another renewal may have written it since the list was read.
  const row = renewableToolConnection(db, user, id);
  if (!row?.sealed || !row.renewal) return null;
  const now = (calls.now ?? Date.now)();
  if (row.expires_at && Date.parse(row.expires_at) >= now + settings().renewMarginMinutes * 60_000) return null;
  const details = forgeDetails(CONNECTOR, row.details);
  if (!details?.app) {
    breakToolConnection(db, user, id, "the GitHub sign-in names no App to renew with: sign in to GitHub again");
    return "github: the sign-in names no App to renew with; sign in again";
  }
  const base = details.base_url.replace(/\/+$/, "");
  let answer: { status: number; body: unknown };
  try {
    answer = await post(`${base}/login/oauth/access_token`,
      { client_id: details.app.client_id, grant_type: "refresh_token", refresh_token: open(secret, Buffer.from(row.renewal)) }, calls);
  } catch (err) {
    return `github: the sign-in was not renewed (${err instanceof Error ? err.message : String(err)}); it is tried again`;
  }
  const grant = Grant.safeParse(answer.body);
  if (answer.status === 200 && grant.success) {
    const written = renewToolConnection(db, user, id, row.sealed, {
      sealed: seal(secret, grant.data.access_token),
      expires_at: expiryOf(grant.data, now),
      renewal: grant.data.refresh_token ? seal(secret, grant.data.refresh_token) : null,
    });
    if (written) for (const listener of listeners) listener(user, id);
    return null;
  }
  const error = OAuthError.safeParse(answer.body);
  if (error.success && ENDED.has(error.data.error)) {
    breakToolConnection(db, user, id, "the GitHub sign-in ended: sign in to GitHub again");
    return "github: the sign-in ended; sign in to GitHub again";
  }
  const said = error.success ? error.data.error_description ?? error.data.error : `HTTP ${answer.status}`;
  return `github: the sign-in was not renewed (${said}); it is tried again`;
}
