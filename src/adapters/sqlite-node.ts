// The Store port on Node: one node:sqlite file (src/ports.ts Store). Workers use Durable Object SQLite instead.
// The calls are synchronous, so no other request runs between a transaction's statements.

import { DatabaseSync } from "node:sqlite";
import type { Db } from "../storage/store.ts";

/** node:sqlite first shipped in Node 22.5. Older Node fails here with a message, not with a missing-module error later. */
const NODE_SQLITE: readonly [number, number] = [22, 5];

export function open(file: string): Db {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < NODE_SQLITE[0] || (major === NODE_SQLITE[0] && minor < NODE_SQLITE[1])) {
    throw new Error(`agentbase needs Node ${NODE_SQLITE.join(".")} or later for node:sqlite; this is ${process.versions.node}`);
  }
  const database = new DatabaseSync(file);
  database.exec("PRAGMA foreign_keys = ON");
  database.exec("PRAGMA journal_mode = WAL");
  return {
    query: (text, params = []) => database.prepare(text).all(...params),
    run: (text, params = []) => ({ changes: Number(database.prepare(text).run(...params).changes) }),
    exec: (text) => database.exec(text),
    transaction<T>(fn: () => T): T {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        database.exec("COMMIT");
        return result;
      } catch (err) {
        database.exec("ROLLBACK");
        throw err;
      }
    },
    close: () => database.close(),
  };
}
