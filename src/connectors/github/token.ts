// The git token a GitHub connection gives its sandboxes. In token mode (github.mode "token", the default) it is the token the person
// signed in with. In app mode it is an installation token of the GitHub App for every repository the App is installed on: minted here
// from the App's key in the control plane's env, kept in memory, and minted again when less than github.appTokenMarginMinutes remain.
// A minted token is the one the sweep gives the running sandboxes (src/connectors/github/keep.ts), so `minted` says when to push.

import { z } from "zod";
import { open } from "../../credentials/vault.ts";
import { runtimeConfig } from "../../runtime.ts";
import { githubAppFromEnv, installationIdFor, installationToken } from "./app.ts";

/** The connector (and git provider) name of GitHub. */
export const GITHUB_CONNECTOR = "github";

/** What a connection row must carry for its token to be chosen. */
export interface GitHubConnection {
  id: string;
  sealed: Uint8Array | null;
  details?: unknown;
}

export interface GitHubToken {
  token: string;
  /** True when this call minted a new App token, so the sandboxes that hold the old one must be given the new one. */
  minted: boolean;
}

/** The GitHub login a sign-in recorded (src/connectors/github/sign-in.ts), which names the account the App is installed on. */
const Details = z.looseObject({ app: z.looseObject({ login: z.string().min(1) }).optional() });

const minted = new Map<string, { token: string; expiresAt: number }>();

/** The token for one connection now. Null when the connection has no key (it cannot be used). */
export async function gitHubToken(secret: Buffer, connection: GitHubConnection, now: Date = new Date()): Promise<GitHubToken | null> {
  if (!connection.sealed) return null;
  const settings = runtimeConfig().github;
  const app = settings.mode === "app" ? githubAppFromEnv(process.env, settings) : null;
  const login = Details.parse(connection.details ?? {}).app?.login;
  if (!app || !login) return { token: open(secret, Buffer.from(connection.sealed)), minted: false };

  const have = minted.get(connection.id);
  if (have && have.expiresAt - now.getTime() > settings.appTokenMarginMinutes * 60_000) return { token: have.token, minted: false };
  const made = await installationToken(app, { installation_id: await installationIdFor(app, login, now) }, now);
  minted.set(connection.id, { token: made.token, expiresAt: Date.parse(made.expiresAt) });
  return { token: made.token, minted: true };
}
