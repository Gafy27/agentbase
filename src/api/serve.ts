// The one process: the session API and the connector gateway, over one SQLite handle. Config is read from
// config.json in the data directory that `init` writes. Started by `agentbase serve` or `npm start` (src/api/main.ts).

import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { createServer } from "./server.ts";
import { Config, loadConfig } from "../config.ts";
import { VaultKey } from "../credentials/vault.ts";
import { createGateway } from "../gateway/core.ts";
import { registry } from "../gateway/registry.ts";
import { open } from "../storage/store.ts";

/** Starts the API and the gateway, and closes both and the database on SIGINT or SIGTERM. */
export function serve(): void {
  const path = join(Config.parse({}).dataDir, "config.json");
  if (!existsSync(path)) throw new Error(`no config at ${path}: run agentbase init first`);
  const config = loadConfig(path);
  if (!config.token || !config.sealKey) throw new Error(`${path} has no token or sealKey: run agentbase init first`);
  const secret = VaultKey.parse(config.sealKey);

  const db = open(config.dbFile);
  const api = createServer(db, { config, secret });
  const gateway = createGateway(db, {
    sealKey: secret,
    ...config.connectors,
    AGENTBASE_PROXY_MAX_IN_FLIGHT: config.limits.inFlight,
    AGENTBASE_PROXY_REQUEST_MS: config.timeouts.proxyRequestMs,
    AGENTBASE_PROXY_RETRY_AFTER_S: config.limits.retryAfterSeconds,
  }, registry);

  api.listen(config.port, config.host, () => console.log(`API on ${config.host}:${config.port}`));
  gateway.listen(config.gatewayPort, config.host, () => console.log(`gateway on ${config.host}:${config.gatewayPort}`));

  // close() stops new connections and resolves once in-flight requests have finished, so the database closes after them.
  const stop = (server: Server) => new Promise<void>((done) => server.close(() => done()));

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, async () => {
      await Promise.all([stop(api), stop(gateway)]);
      db.close();
    });
  }
}
