// The model login of an agent, and how it reaches the sandbox. A login is one agent's (its file, its parse, its token), stored sealed under
// the provider the agent names. It is opened here, just before a run, and copied into the sandbox by a command (src/agents/files.ts).
// Nothing else holds it in the clear.

import { open, seal } from "../credentials/vault.ts";
import { subscriptionSealed, updateSubscriptionSealed, type Db } from "../storage/store.ts";
import type { AgentProvider } from "./agent.ts";
import { placeFile, readBackFile } from "./files.ts";

/** A login chosen for one run. `plain` is the value in the clear; it lives only as long as the run's command. */
export interface Login {
  plain: string;
  /** The sealed value as stored, to detect a refresh on read-back. */
  sealed: Buffer;
}

/** The user's live login for an agent, opened for one run, or null when there is none (the run is refused before a sandbox exists). */
export function loginFor(db: Db, key: Buffer, user: string, agent: AgentProvider): Login | null {
  const sealed = subscriptionSealed(db, user, agent.login.provider);
  return sealed ? { plain: open(key, sealed), sealed } : null;
}

/** The shell command that places the login in `dir` in the sandbox. Run before each launch. It refuses a login the agent cannot parse. */
export function placeLogin(agent: AgentProvider, login: Login, dir: string): string {
  agent.login.parse(login.plain);
  return placeFile(dir, agent.login.file, login.plain);
}

/**
 * Stores a login the sandbox refreshed, so the stored copy is the one the agent can still refresh. It is written only while the stored
 * login is still the one `login` was opened from, so a login connected since then is not overwritten. Returns whether it changed. A missing
 * or unreadable file changes nothing: the stored login stays as it was. Writing the same token again changes nothing, so this is idempotent.
 */
export function writeBack(db: Db, key: Buffer, login: Login, user: string, agent: AgentProvider, readBack: string): boolean {
  if (!readBack.trim()) return false;
  try {
    agent.login.parse(readBack);
    if (agent.login.tokenOf(readBack) === agent.login.tokenOf(login.plain)) return false;
  } catch {
    return false;
  }
  return updateSubscriptionSealed(db, user, agent.login.provider, login.sealed, seal(key, readBack));
}

/**
 * Reads back a placed login after a session ends. `run` executes a shell command in the sandbox and returns its output; it may throw, and
 * then the stored login stays as it was. The login is read from `dir`, the directory it was placed in.
 */
export async function keepRefreshedLogin(db: Db, key: Buffer, login: Login, user: string, agent: AgentProvider, dir: string, run: (command: string) => Promise<string>): Promise<boolean> {
  return writeBack(db, key, login, user, agent, await run(readBackFile(dir, agent.login.file)));
}
