// The GitHub App the control plane can mint a sandbox's git token from. Kept for when GitHub moves off the personal token (config
// github.mode = "app"; the default is "token"). A launch asks for an installation token for the repositories the person selected: it
// expires within the hour, it covers only those repositories, and the App's private key and the minting never reach the sandbox. The
// token serves git over HTTPS and gh's REST calls alike.

import { createSign } from "node:crypto";
import { z } from "zod";
import { Protocol } from "../../config.ts";
import { GITHUB_DEFAULT_BASE, githubApiBase } from "../git/github.ts";

/** The App as the control plane has it: its id and private key (from the control plane's env), and the API it is called at. */
export interface GitHubApp {
  appId: string;
  privateKey: string;
  apiBase: string;
  apiVersion: string;
  /** How long one call to GitHub may take, in milliseconds. Config: github.timeoutSeconds. */
  timeoutMs: number;
  /** What a token may do (GitHub's permission names and "read" or "write"). Config: github.permissions. */
  permissions: Record<string, string>;
  fetch?: typeof fetch;
}

const { maxSeconds: JWT_MAX_SECONDS, skewSeconds: JWT_SKEW_SECONDS } = Protocol.githubAppJwt;

/** A connection to a GitHub App installation: its id, and the repositories the person selected, as `owner/name`. */
export const GitHubInstallation = z.object({
  installation_id: z.number().int().positive(),
  /** The repositories to name, as `owner/name`. Absent: every repository the App is installed on. */
  repositories: z.array(z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)).min(1).max(500).optional(),
});
export type GitHubInstallation = z.output<typeof GitHubInstallation>;

export class GitHubAppError extends Error {}

/** The page a person installs the App on, from its URL name (config github.appSlug). It is GitHub's address, so it is built here. */
export const installPageUrl = (appSlug: string): string => `https://github.com/apps/${appSlug}/installations/new`;

const base64url = (text: string) => Buffer.from(text).toString("base64url");

/** The App's JWT, signed RS256 with its private key. Only the App's own calls use it; a sandbox never sees one. */
export function appJwt(appId: string, privateKey: string, nowSeconds: number): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat: nowSeconds - JWT_SKEW_SECONDS, exp: nowSeconds + JWT_MAX_SECONDS - JWT_SKEW_SECONDS, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString("base64url")}`;
}

const headers = (app: GitHubApp, bearer: string) => ({
  authorization: `Bearer ${bearer}`,
  accept: "application/vnd.github+json",
  "x-github-api-version": app.apiVersion,
});

/** GitHub's own message for a refused call, or the status alone. It never carries the App's key or the token. */
async function refusal(res: Response, what: string): Promise<GitHubAppError> {
  const message = await res.json().then((body) => z.object({ message: z.string() }).parse(body).message).catch(() => "");
  return new GitHubAppError(`GitHub refused ${what} (${res.status})${message ? `: ${message}` : ""}`);
}

/**
 * An installation token for the named repositories (`owner/name`). GitHub takes repository names without the owner, and the owner is the
 * installation's own. The token's permissions are the App's configured ones, never more.
 */
export async function installationToken(app: GitHubApp, installation: GitHubInstallation, now: Date = new Date()): Promise<{ token: string; expiresAt: string }> {
  const jwt = appJwt(app.appId, app.privateKey, Math.floor(now.getTime() / 1000));
  const repositories = installation.repositories?.map((full) => full.split("/")[1]!);
  const res = await (app.fetch ?? fetch)(`${app.apiBase}/app/installations/${installation.installation_id}/access_tokens`, {
    method: "POST",
    headers: { ...headers(app, jwt), "content-type": "application/json" },
    body: JSON.stringify({ ...(repositories ? { repositories } : {}), permissions: app.permissions }),
    signal: AbortSignal.timeout(app.timeoutMs),
  });
  if (!res.ok) throw await refusal(res, "an installation token");
  const body = z.object({ token: z.string().min(1), expires_at: z.string().min(1) }).parse(await res.json());
  return { token: body.token, expiresAt: body.expires_at };
}

/** The account (user or organization) an installation is on, by its login. Checked when a person connects the App. */
export async function installationAccount(app: GitHubApp, installationId: number, now: Date = new Date()): Promise<string> {
  const jwt = appJwt(app.appId, app.privateKey, Math.floor(now.getTime() / 1000));
  const res = await (app.fetch ?? fetch)(`${app.apiBase}/app/installations/${installationId}`, {
    method: "GET",
    headers: headers(app, jwt),
    signal: AbortSignal.timeout(app.timeoutMs),
  });
  if (!res.ok) throw await refusal(res, "the installation");
  return z.object({ account: z.object({ login: z.string().min(1) }) }).parse(await res.json()).account.login;
}

/**
 * The App as the control plane has it, from its env (AGENTBASE_GITHUB_APP_ID, AGENTBASE_GITHUB_APP_PRIVATE_KEY, the key with its line breaks
 * written as \n). Null when either is unset. Read at each mint, so the key is never kept in memory beyond the call that needs it.
 */
export function githubAppFromEnv(env: NodeJS.ProcessEnv, settings: { callSeconds: number; appPermissions: Record<string, string> }): GitHubApp | null {
  const appId = env.AGENTBASE_GITHUB_APP_ID;
  const pem = env.AGENTBASE_GITHUB_APP_PRIVATE_KEY;
  if (!appId || !pem) return null;
  return {
    appId,
    privateKey: pem.replace(/\\n/g, "\n"),
    apiBase: githubApiBase(GITHUB_DEFAULT_BASE),
    apiVersion: "2022-11-28",
    timeoutMs: settings.callSeconds * 1000,
    permissions: settings.appPermissions,
  };
}

/** The installation of the App on the account `login` (a user or an organization). Refused when the App is not installed there. */
export async function installationIdFor(app: GitHubApp, login: string, now: Date = new Date()): Promise<number> {
  const jwt = appJwt(app.appId, app.privateKey, Math.floor(now.getTime() / 1000));
  const res = await (app.fetch ?? fetch)(`${app.apiBase}/app/installations?per_page=100`, {
    method: "GET",
    headers: headers(app, jwt),
    signal: AbortSignal.timeout(app.timeoutMs),
  });
  if (!res.ok) throw await refusal(res, "the App's installations");
  const found = z.array(z.object({ id: z.number().int().positive(), account: z.object({ login: z.string().min(1) }) })).parse(await res.json())
    .find((installation) => installation.account.login.toLowerCase() === login.toLowerCase());
  if (!found) throw new GitHubAppError(`the GitHub App is not installed on ${login}: install it on that account, or sign in as an account it is installed on`);
  return found.id;
}

/** The accounts the App is installed on (their logins), read with the App's own key. Memoised for ten seconds, so a screen polling for the install does not call GitHub each time. */
const installAccountsMemo = new Map<string, { at: number; logins: string[] }>();
export async function installedAccounts(app: GitHubApp, now: Date = new Date()): Promise<string[]> {
  const have = installAccountsMemo.get(app.appId);
  if (have && now.getTime() - have.at < 10_000) return have.logins;
  const jwt = appJwt(app.appId, app.privateKey, Math.floor(now.getTime() / 1000));
  const res = await (app.fetch ?? fetch)(`${app.apiBase}/app/installations?per_page=100`, {
    method: "GET",
    headers: headers(app, jwt),
    signal: AbortSignal.timeout(app.timeoutMs),
  });
  if (!res.ok) throw await refusal(res, "the App's installations");
  const logins = z.array(z.object({ account: z.object({ login: z.string().min(1) }) })).parse(await res.json()).map((i) => i.account.login);
  installAccountsMemo.set(app.appId, { at: now.getTime(), logins });
  return logins;
}
