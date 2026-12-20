// The one process: the session API, over one SQLite handle. Config is read from config.json in the data directory that `init` writes.
// The Composio key is read from the control plane's env (COMPOSIO_API_KEY) and nowhere else: it never reaches a sandbox or a file.
// Started by `agentbase serve` or `npm start` (src/api/main.ts).

import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { createServer } from "./server.ts";
import { Config, loadConfig } from "../config.ts";
import { VaultKey } from "../credentials/vault.ts";
import { sdkRouter } from "../composio/sdk.ts";
import { open } from "../adapters/sqlite-node.ts";

/** The control plane's Composio key, from its env. Unset: the tools are off, and a launch with enabled tools says so. */
const ComposioKey = z.string().min(1).optional();

/** Starts the API, and closes it and the database on SIGINT or SIGTERM. */
export function serve(): void {
  const path = join(Config.parse({}).dataDir, "config.json");
  if (!existsSync(path)) throw new Error(`no config at ${path}: run agentbase init first`);
  const config = loadConfig(path);
  if (!config.token || !config.sealKey) throw new Error(`${path} has no token or sealKey: run agentbase init first`);
  const secret = VaultKey.parse(config.sealKey);
  const composioKey = ComposioKey.parse(process.env.COMPOSIO_API_KEY);
  const router = composioKey === undefined ? null : sdkRouter({ apiKey: composioKey, baseUrl: config.composio.baseUrl, catalogTtlSeconds: config.composio.catalogTtlSeconds, catalogLimit: config.composio.catalogLimit });

  const db = open(config.dbFile);
  const api = createServer(db, { config, secret, router, idle: true });

  api.listen(config.port, config.host, () => console.log(`API on ${config.host}:${config.port}`));

  // close() stops new connections and resolves once in-flight requests have finished, so the database closes after them.
  const stop = (server: Server) => new Promise<void>((done) => server.close(() => done()));

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, async () => {
      await stop(api);
      db.close();
    });
  }
}
