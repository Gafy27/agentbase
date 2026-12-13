// What ends with a Claude Code session (docs/tokens-on-demand.md). A connector that hands a token to a sandbox
// registers how to revoke it here; ending the session runs those revocations and deletes the session's placeholders, so the sandbox
// can no longer ask for a token. The registry lives in the process that serves both the API and the gateway (serve/main.ts).

import type { Db } from "../storage/store.ts";
import { deleteSessionPlaceholders } from "../storage/store.ts";

type Revoke = () => Promise<void>;
const revokes = new Map<string, Revoke[]>();

/** Records how to revoke one token a session was given. */
export function onSessionEnd(session: string, revoke: Revoke): void {
  revokes.set(session, [...(revokes.get(session) ?? []), revoke]);
}

/**
 * Ends a session: its placeholders are deleted first, so no new token can be asked for, then each token it was given is revoked. A
 * revocation that fails is logged and skipped; the token expires on its own within the hour.
 */
export async function endSession(db: Db, session: string): Promise<void> {
  deleteSessionPlaceholders(db, session);
  const pending = revokes.get(session) ?? [];
  revokes.delete(session);
  for (const revoke of pending) {
    await revoke().catch((err: unknown) => console.error(`session ${session}: a token could not be revoked`, err));
  }
}
