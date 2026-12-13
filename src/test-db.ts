// The one test helper for storage (phase-20 P20.5.1). A fresh SQLite file in a temporary directory, migrated, with its one user.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { init, open, type Db } from "./storage/store.ts";

/** A Db plus the one user init made. close() closes the file and removes the directory. */
export type TempDb = Db & { user: string; dir: string };

export function tempDb(): TempDb {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-test-"));
  const db = open(join(dir, "agentbase.db"));
  const user = init(db);
  return {
    ...db,
    user,
    dir,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
