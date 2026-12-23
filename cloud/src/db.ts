// Adapts a Durable Object's SQLite storage to the Db shape src/storage/store.ts uses (query / run / exec / transaction).
// The DO SQL API is synchronous, like node:sqlite, so the store's synchronous call style carries over.

export interface SqlApi {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}
export interface SqlCursor {
  toArray(): Record<string, unknown>[];
}

/** Splits the schema into statements. Comments are stripped first, so a ';' in a comment cannot split a statement. */
export function statementsOf(schema: string): string[] {
  return schema
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export class SqlDb {
  constructor(private readonly sql: SqlApi, private readonly transactionSync: <T>(fn: () => T) => T) {}

  query(text: string, params: unknown[] = []): Record<string, unknown>[] {
    return this.sql.exec(text, ...params).toArray();
  }

  /** Runs a statement that changes rows and returns how many it changed (SQLite's changes()). */
  run(text: string, params: unknown[] = []): { changes: number } {
    this.sql.exec(text, ...params);
    const [row] = this.sql.exec("SELECT changes() AS n").toArray();
    return { changes: Number(row?.n ?? 0) };
  }

  exec(text: string): void {
    for (const statement of statementsOf(text)) this.sql.exec(statement);
  }

  transaction<T>(fn: () => T): T {
    return this.transactionSync(fn);
  }
}
