// Which key a machine runs on, and the sandbox adapter built from it (P8.1 D5, D7). The key is opened for one call and not kept.

import { z } from "zod";
import type { Provider } from "../agent-spec/index.ts";
import { open } from "../credentials/vault.ts";
import type { BuildLock } from "../sandbox/provision.ts";
import { connectionKey, many, type Db } from "../storage/store.ts";
import type { Adapters, SandboxAdapter } from "./ports.ts";

/** No usable connection. A turn that needs one fails with this reason before any sandbox is created (P8.1 D5). */
export class NoConnectionError extends Error {}

/**
 * D7: a named connection is used as it is. With none named, the provider's only connection is used. Several connections
 * with none named is an error, so a key is never picked by chance.
 */
export async function resolveConnection(db: Db, org: string, provider: Provider, named: string | null): Promise<string> {
  if (named) return named;
  const names = await many(db, z.object({ name: z.string() }),
    "SELECT name FROM sandbox_connections WHERE org_id = $1 AND provider = $2", [org, provider]);
  if (names.length === 1) return names[0]!.name;
  throw new NoConnectionError(names.length === 0
    ? `no ${provider} connection: run agentbase provider add ${provider}`
    : `several ${provider} connections: name one with connection in the sandbox block`);
}

/** D5: opens the connection's key for this one call and builds the adapter from it. */
export async function sandboxFor(db: Db, adapters: Adapters, secret: Buffer, org: string, provider: Provider, connection: string): Promise<SandboxAdapter> {
  const sealed = await connectionKey(db, org, provider, connection);
  if (!sealed) throw new NoConnectionError(`no ${provider} connection named ${connection}: run agentbase provider add`);
  return adapters.sandbox(provider, open(secret, sealed));
}

/** The build lock of one connection's account (P6.1): one row per image being built, so no two workers build it at once. */
export const buildLock = (db: Db, org: string, provider: Provider, connection: string): BuildLock => ({
  async claim(image, staleMs) {
    const taken = await many(db, z.object({ image: z.string() }),
      `INSERT INTO image_builds (org_id, provider, connection, image) VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, provider, connection, image) DO UPDATE SET started_at = now()
       WHERE image_builds.started_at < now() - $5::int * interval '1 millisecond'
       RETURNING image`, [org, provider, connection, image, staleMs]);
    return taken.length === 1;
  },
  async release(image) {
    await db.query("DELETE FROM image_builds WHERE org_id = $1 AND provider = $2 AND connection = $3 AND image = $4", [org, provider, connection, image]);
  },
});
