// The connector proxy (P10.1 D1, D5, D7; P12.1 D1, D6, D7, D9, D10, D11). A thin server over the gateway core: the definitions say what each
// connector is, and the core serves them all. It reads Postgres, the vault key, and only the keys the definitions give the proxy role (D7).

import type http from "node:http";
import { z } from "zod";
import { VaultKey } from "../credentials/vault.ts";
import { processEnv } from "../gateway/config.ts";
import { createGateway, GatewayTuning } from "../gateway/core.ts";
import { MemoryConfig } from "../memory/memory.ts";
import { registry } from "../gateway/registry.ts";
import type { Db } from "../storage/store.ts";

export const ProxyConfig = processEnv("proxy", { AGENTBASE_SECRET_KEY: VaultKey, ...GatewayTuning.shape, ...MemoryConfig.shape }, registry);
export type ProxyConfig = z.output<typeof ProxyConfig>;

export function createProxy(db: Db, cfg: ProxyConfig): http.Server {
  return createGateway(db, cfg, registry);
}
