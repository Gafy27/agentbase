// One-off: applies the P17.3 schema to the database in DATABASE_URL (the same migration bootstrap runs, without creating an org or invite).
//   node --env-file-if-exists=.env migrate-p17-3.mjs
import pg from "pg";
import { migrate } from "./src/storage/store.ts";

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  await migrate(db);
  const { rows } = await db.query(
    "select column_name from information_schema.columns where table_schema = 'agentbase' and table_name = 'sessions' and column_name in ('rotate', 'brief', 'checkpoint', 'context_tokens')");
  console.log("sessions P17.3 columns:", rows.map((r) => r.column_name).join(", "));
} finally {
  await db.end();
}
