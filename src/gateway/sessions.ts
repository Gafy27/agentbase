// What ends with a Claude Code session. Ending it deletes the session's placeholders, so its sandbox can no longer reach a connector
// through the gateway. A direct connector's key in a sandbox is the person's own and is not revoked here.

import type { Db } from "../storage/store.ts";
import { deleteSessionPlaceholders } from "../storage/store.ts";

export async function endSession(db: Db, session: string): Promise<void> {
  deleteSessionPlaceholders(db, session);
}
