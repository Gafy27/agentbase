// The connector proxy process (P10.1 D1; P12.1 D1). Run with `npm run proxy`, on its public hostnames behind the tunnel: one per
// connector, each a host the proxy routes by.
//   DATABASE_URL=postgres://... AGENTBASE_SECRET_KEY=<base64 of 32 bytes> AGENTBASE_MODEL_PROXY_URL=https://... \
//     [AGENTBASE_GITHUB_URL=... AGENTBASE_GITHUB_APP_ID=... AGENTBASE_GITHUB_APP_KEY=...] [AGENTBASE_FIRECRAWL_URL=...] [PORT=3001] npm run proxy

import pg from "pg";
import { z } from "zod";
import { createProxy, ProxyConfig } from "./proxy.ts";

const { DATABASE_URL, PORT } = z.object({ DATABASE_URL: z.url(), PORT: z.coerce.number().default(3001) }).parse(process.env);
createProxy(new pg.Pool({ connectionString: DATABASE_URL }), ProxyConfig.parse(process.env))
  .listen(PORT, () => console.log(`connector proxy on :${PORT}`));
