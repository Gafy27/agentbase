// Runs the session API against Postgres. Create the schema, org and key first with `npm run bootstrap`.
//   DATABASE_URL=postgres://... AGENTBASE_SECRET_KEY=<base64 of 32 bytes> [PORT=3000] npm run serve

import pg from "pg";
import { z } from "zod";
import { VaultKey } from "../credentials/vault.ts";
import { createServer } from "./server.ts";

const { DATABASE_URL, PORT, AGENTBASE_SECRET_KEY } = z.object({
  DATABASE_URL: z.url(),
  PORT: z.coerce.number().default(3000),
  AGENTBASE_SECRET_KEY: VaultKey,
}).parse(process.env);
createServer(new pg.Pool({ connectionString: DATABASE_URL }), { secret: AGENTBASE_SECRET_KEY })
  .listen(PORT, () => console.log(`session API on :${PORT}`));
