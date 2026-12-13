// The user's Claude login, and how it reaches the sandbox (see src/claude/native.ts). The login is the user's subscription (phase-20 D1: one user,
// no org key). It is opened here, just before a run, and copied into the sandbox by a command (src/claude/native.ts). Nothing else holds it in the clear.

import { open, seal } from "../credentials/vault.ts";
import { subscriptionSealed, updateSubscriptionSealed, type Db } from "../storage/store.ts";
import { CredentialsFile, deliverSubscription, parseCredentials, readBackSubscription } from "./native.ts";

export const PROVIDER = "anthropic";

/** A login chosen for one run. `plain` is the value in the clear; it lives only as long as the run's command. */
export interface Login {
  plain: string;
  /** The sealed value as stored, to detect a refresh on read-back. */
  sealed: Buffer;
}

/** The user's live subscription login, opened for one run, or null when there is none (the run is refused before a sandbox exists). */
export function loginFor(db: Db, key: Buffer, user: string): Login | null {
  const sealed = subscriptionSealed(db, user, PROVIDER);
  return sealed ? { plain: open(key, sealed), sealed } : null;
}

/** Rebuilds a login from its sealed copy. */
export const sealedLogin = (key: Buffer, sealed: Buffer): Login => ({ plain: open(key, sealed), sealed });

/** The shell command that places the login in `dir` in the sandbox. Run before each launch. */
export const placeLogin = (login: Login, dir: string): string => deliverSubscription(parseCredentials(login.plain), dir);

/**
 * Stores a login the sandbox refreshed, so the stored copy is the one Claude Code can still refresh. Returns whether it changed. A missing
 * or unreadable file changes nothing: the stored login stays as it was.
 */
export function writeBack(db: Db, key: Buffer, login: Login, user: string, readBack: string): boolean {
  if (!readBack.trim()) return false;
  let creds: CredentialsFile;
  try {
    creds = parseCredentials(readBack);
  } catch {
    return false;
  }
  if (creds.claudeAiOauth.accessToken === parseCredentials(login.plain).claudeAiOauth.accessToken) return false;
  updateSubscriptionSealed(db, user, PROVIDER, seal(key, readBack));
  return true;
}

/**
 * Reads back a placed login after a session ends. `run` executes a shell command in the sandbox and returns its output; it may throw, and
 * then the stored login stays as it was. The login is read from `dir`, the directory it was placed in.
 */
export async function keepRefreshedLogin(db: Db, key: Buffer, login: Login, user: string, dir: string, run: (command: string) => Promise<string>): Promise<boolean> {
  return writeBack(db, key, login, user, await run(readBackSubscription(dir)));
}
