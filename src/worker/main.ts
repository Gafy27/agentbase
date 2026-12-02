// The worker process (P2.1). Run with `npm run worker`. It builds the adapters from the environment and runs the loops in
// worker.ts. On SIGINT or SIGTERM it finishes the turn in progress; a second signal stops it at once, and the lease lets
// another worker finish the turn.
//   DATABASE_URL=postgres://... AGENTBASE_IMAGE_TAG=<tag> AGENTBASE_SECRET_KEY=<base64 of 32 bytes>
//   AGENTBASE_MODEL_PROXY_URL=https://... [AGENTBASE_SUBSCRIPTION_USERS=<user ids>] npm run worker

import pg from "pg";
import { z } from "zod";
import { harnessAdapters } from "../harness/index.ts";
import { Config } from "../sandbox/adapter.ts";
import { sandboxAdapters } from "../sandbox/index.ts";
import { startWorker } from "./worker.ts";

const { DATABASE_URL, ...workerEnv } = z.object({
  DATABASE_URL: z.url(), AGENTBASE_SECRET_KEY: z.string(), AGENTBASE_MODEL_PROXY_URL: z.string(), AGENTBASE_SUBSCRIPTION_USERS: z.string().optional(),
}).parse(process.env);
const db = new pg.Pool({ connectionString: DATABASE_URL });
const stop = startWorker(db, { sandbox: sandboxAdapters(Config.parse(process.env)), harnesses: harnessAdapters }, workerEnv);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    console.log(`${signal}: finishing the turn in progress`);
    void stop().then(() => db.end());
  });
}
console.log("worker running");
