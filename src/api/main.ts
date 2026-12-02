// Runs the session API against Postgres. Create the schema, org and key first with `npm run bootstrap`.
//   DATABASE_URL=postgres://... [PORT=3000] npm run serve

import pg from "pg";
import { z } from "zod";
import { createServer } from "./server.ts";

const { DATABASE_URL, PORT } = z.object({ DATABASE_URL: z.url(), PORT: z.coerce.number().default(3000) }).parse(process.env);
createServer(new pg.Pool({ connectionString: DATABASE_URL })).listen(PORT, () => console.log(`session API on :${PORT}`));
