// The model proxy process (P10.1 D1). Run with `npm run proxy`, on its own hostname behind the tunnel.
//   DATABASE_URL=postgres://... AGENTBASE_SECRET_KEY=<base64 of 32 bytes> AGENTBASE_SUBSCRIPTION_USERS=<user ids> [PORT=3001] npm run proxy

import pg from "pg";
import { z } from "zod";
import { createProxy, ProxyConfig } from "./proxy.ts";

const { DATABASE_URL, PORT } = z.object({ DATABASE_URL: z.url(), PORT: z.coerce.number().default(3001) }).parse(process.env);
createProxy(new pg.Pool({ connectionString: DATABASE_URL }), ProxyConfig.parse(process.env))
  .listen(PORT, () => console.log(`model proxy on :${PORT}`));
