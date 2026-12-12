// Runs the session API against Postgres. Create the schema, org and key first with `npm run bootstrap`.
//   DATABASE_URL=postgres://... AGENTBASE_SECRET_KEY=<base64 of 32 bytes> AGENTBASE_MODEL_PROXY_URL=https://... [PORT=3000] [AGENTBASE_CLIENT_IP_HEADER=cf-connecting-ip] npm run serve
// The model proxy URL is the one the worker uses: interactive sessions (P18.2) are planned here, so they need it too.
// Google sign-in (optional) needs all three of GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and AGENTBASE_PUBLIC_URL, the last being the
// address the browser uses, and <AGENTBASE_PUBLIC_URL>/auth/google/callback must be registered with Google.
// A connector's device flow reads its App's public identity from the keys its definition gives the API (P15.2 D7); never a private key.

import pg from "pg";
import { z } from "zod";
import { GoogleConfig } from "../auth/google.ts";
import { VaultKey } from "../credentials/vault.ts";
import { processEnv } from "../gateway/config.ts";
import { registry } from "../gateway/registry.ts";
import { createServer } from "./server.ts";

const env = processEnv("api", {
  DATABASE_URL: z.url(),
  PORT: z.coerce.number().default(3000),
  AGENTBASE_SECRET_KEY: VaultKey,
  AGENTBASE_CLIENT_IP_HEADER: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  AGENTBASE_PUBLIC_URL: z.string().optional(),
  AGENTBASE_CLI_DIR: z.string().optional(),
}, registry).parse(process.env);
const google = env.GOOGLE_CLIENT_ID
  ? GoogleConfig.parse({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, publicUrl: env.AGENTBASE_PUBLIC_URL })
  : undefined;
createServer(new pg.Pool({ connectionString: env.DATABASE_URL }), {
  secret: env.AGENTBASE_SECRET_KEY, clientIpHeader: env.AGENTBASE_CLIENT_IP_HEADER, google, env,
  publicUrl: env.AGENTBASE_PUBLIC_URL, cliDir: env.AGENTBASE_CLI_DIR, modelProxyUrl: z.url().parse(env.AGENTBASE_MODEL_PROXY_URL),
}).listen(env.PORT, () => console.log(`session API on :${env.PORT}${google ? " (Google sign-in on)" : ""}`));
