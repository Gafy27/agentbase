// Operator-only command (P1.2 D5): create an org and its first API key.
//   DATABASE_URL=postgres://... npm run bootstrap -- <org name>

import pg from "pg";
import { z } from "zod";
import { createKey, createOrg, migrate } from "./store.ts";

const { DATABASE_URL } = z.object({ DATABASE_URL: z.url() }).parse(process.env);
const db = new pg.Pool({ connectionString: DATABASE_URL });
try {
  await migrate(db);
  const org = await createOrg(db, process.argv[2] ?? "");
  const { key } = await createKey(db, org.id);
  console.log(`org ${org.id}\nkey ${key}\nThe key is shown once; only its hash is stored.`);
} finally {
  await db.end();
}
