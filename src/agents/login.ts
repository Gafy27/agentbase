// The model login of an agent, and how it reaches the sandbox. A login is one agent's (its file, its parse, its token), stored sealed under
// the provider the agent names. It is opened here, just before a run, and copied into the sandbox by a command (src/agents/files.ts).
// Nothing else holds it in the clear.

import { messageOf } from "../acp/core/protocol.ts";
import { open, seal } from "../credentials/vault.ts";
import { runtimeConfig } from "../runtime.ts";
import { quote } from "../sandbox/shell.ts";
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

/** The refresh in progress per user and provider: the next one waits for it (freshenLogins). */
const refreshing = new Map<string, Promise<unknown>>();

/**
 * Refreshes the stored login of each agent whose sign-in is due (AgentLogin.refreshDue), before a run takes its copy. The new login is
 * stored only while the one it started from is still stored (updateSubscriptionSealed), so a login connected meanwhile is not overwritten.
 * Refreshes of one user's login run one at a time: OpenAI rotates the refresh token, so two at once would retire each other's. Never
 * throws: a refresh that fails keeps the stored login, is logged, and the run goes on with the tokens it has.
 */
export async function freshenLogins(db: Db, key: Buffer, user: string, agents: readonly AgentProvider[], now: Date = new Date()): Promise<void> {
  // The margin is config (limits.loginRefreshHours): a sign-in this close to its expiry is refreshed before a run.
  const marginMs = runtimeConfig().limits.loginRefreshHours * 60 * 60_000;
  for (const agent of agents) {
    const lock = `${user}\0${agent.login.provider}`;
    const next = (refreshing.get(lock) ?? Promise.resolve()).then(() => refreshStored(db, key, user, agent, now, marginMs));
    refreshing.set(lock, next.catch(() => undefined));
    await next.catch((err: unknown) => console.error(`agent login ${agent.name}: ${messageOf(err)}`));
  }
}

async function refreshStored(db: Db, key: Buffer, user: string, agent: AgentProvider, now: Date, marginMs: number): Promise<boolean> {
  const login = loginFor(db, key, user, agent);
  if (!login || !agent.login.refresh || !agent.login.refreshDue?.(login.plain, now.getTime(), marginMs)) return false;
  try {
    const fresh = await agent.login.refresh(login.plain, now);
    return updateSubscriptionSealed(db, user, agent.login.provider, login.sealed, seal(key, fresh));
  } catch (err) {
    // The message names the cause (a refused sign-in, a network failure) and never the login.
    console.error(`agent login ${agent.name}: ${messageOf(err)}`);
    return false;
  }
}

/** The part of a sandbox runner a login is placed through: a command, and where the provider has one, a file write (src/agent/runner.ts). */
export interface LoginIo {
  run(sandbox: string, command: string): Promise<string>;
  writeFile?(sandbox: string, path: string, text: string): Promise<void>;
}

/**
 * Places a login in `relDir`, a directory relative to the sandbox user's HOME (src/agents/paths.ts sessionDirPath). Where the provider can
 * write a file through its own API, the login goes that way and never appears in a command line. Otherwise it is placed by the shell
 * command (placeLogin), as before. Either way the directory is made private first, so the login is never readable by others, even briefly.
 */
export async function placeLoginFile(io: LoginIo, sandbox: string, agent: AgentProvider, login: Login, relDir: string): Promise<void> {
  if (!io.writeFile) {
    await io.run(sandbox, placeLogin(agent, login, `"$HOME/${relDir}"`));
    return;
  }
  agent.login.parse(login.plain);
  const home = (await io.run(sandbox, 'printf %s "$HOME"')).trim();
  if (!home.startsWith("/")) throw new Error("could not find the sandbox's home directory");
  const dir = `${home}/${relDir}`;
  const file = `${dir}/${agent.login.file}`;
  await io.run(sandbox, `(umask 077; mkdir -p ${quote(dir)} && chmod 700 ${quote(dir)})`);
  await io.writeFile(sandbox, file, login.plain);
  await io.run(sandbox, `chmod 600 ${quote(file)}`);
}
