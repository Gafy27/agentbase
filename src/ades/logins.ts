// The local server's side of the ADE agent login sync: the stored logins are the local database's, sealed with the local key. The sync itself
// (what to place, what to store, the sandbox script) is src/ades/login-sync.ts, shared with the Worker (cloud/src/ades.ts).

import { open, seal } from "../credentials/vault.ts";
import { pairedAdesOf, type MachineRow } from "../storage/entities.ts";
import { subscriptionSealed, updateSubscriptionSealed, type Db } from "../storage/store.ts";
import { syncAdeGit } from "./git.ts";
import { keepLogins, syncLogins, type AdeLoginStore, type Synced } from "./login-sync.ts";
import { AGENT_LIST } from "../agents/registry.ts";
import type { AgentProvider } from "../agents/agent.ts";

/** The login store over the local database: a login is opened with the local key, and a refresh is sealed with it. */
export function localLoginStore(db: Db, key: Buffer, user: string): AdeLoginStore {
  return {
    async read(provider) {
      const sealed = subscriptionSealed(db, user, provider);
      return sealed === null ? null : { plain: open(key, sealed), expected: sealed };
    },
    async replace(provider, expected, text) {
      return updateSubscriptionSealed(db, user, provider, expected, seal(key, text));
    },
  };
}

/**
 * Brings the logins of the ADE agents on one sandbox in step with the local store (src/ades/login-sync.ts syncLogins). Throws when the sandbox
 * cannot be read or written, with no login in the message.
 */
export function syncAdeLogins(db: Db, key: Buffer, user: string, run: (command: string) => Promise<string>, agents: readonly AgentProvider[] = AGENT_LIST): Promise<Synced[]> {
  return syncLogins(localLoginStore(db, key, user), run, agents);
}

/**
 * Syncs the logins (and git credentials) on a machine that has a paired service ADE (src/storage/store.ts markPaired); a machine with none
 * is left alone. It never throws: the work it runs beside (a pairing, a session, a turn) goes on, and the next sync tries again. The log
 * names the machine only. `runAsRoot` is optional: without it, git helpers still land in the user home for T3.
 */
export async function keepAdeLogins(
  db: Db,
  key: Buffer,
  user: string,
  machine: Pick<MachineRow, "name" | "paired_ades">,
  run: (command: string) => Promise<string>,
  runAsRoot?: (command: string) => Promise<string>,
): Promise<void> {
  if (pairedAdesOf(machine.paired_ades).length === 0) return;
  await keepLogins(localLoginStore(db, key, user), machine.name, run, AGENT_LIST);
  try {
    await syncAdeGit(db, key, user, run, runAsRoot);
  } catch (err) {
    console.error(`machine ${machine.name}: ADE git credentials not synced: ${err instanceof Error ? err.message : String(err)}`);
  }
}
