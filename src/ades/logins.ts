// Puts each agent's stored login into the sandbox's own home (~/.claude, ~/.codex, ~/.grok), where a service ADE such as T3 Code reads it.
// Before the copy, the login the sandbox refreshed is read back, so the stored login is the newest one and is not overwritten by an older copy.
// Runs before a service is installed or paired, so the service starts with the login already in place.

import { keepRefreshedLogin, loginFor, placeLogin } from "../agents/login.ts";
import { AGENT_LIST } from "../agents/registry.ts";
import { serviceHome } from "../agents/paths.ts";
import type { Db } from "../storage/store.ts";
import type { AdeOps } from "./core.ts";

/** Copies every agent login the user has into the sandbox's home for that agent. An agent with no stored login is skipped. */
export async function placeAgentLogins(db: Db, secret: Buffer, user: string, ops: AdeOps, id: string): Promise<void> {
  for (const agent of AGENT_LIST) {
    const dir = serviceHome(agent.binary);
    const stored = loginFor(db, secret, user, agent);
    if (stored === null) continue;
    // Keep any token the sandbox refreshed since the last copy, then place the newest stored login.
    await keepRefreshedLogin(db, secret, stored, user, agent, dir, (command) => ops.run(id, command));
    const login = loginFor(db, secret, user, agent);
    if (login === null) continue;
    await ops.run(id, placeLogin(agent, login, dir));
  }
}
