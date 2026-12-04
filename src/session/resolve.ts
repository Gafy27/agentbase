// Where a session runs and on which model, resolved when the session is made (P14.1 D3, D11), and which connection a sandbox uses
// (P8.1 D7). The resolved values are stored on the session, so a later change to the org's defaults does not move it.

import { z } from "zod";
import { ConnectionName, PROVIDERS, SandboxId, type Provider } from "../agent-spec/index.ts";
import { ModelView } from "../storage/entities.ts";
import { ConflictError, defaultProvider, many, NotFoundError, type Db, type Placement } from "../storage/store.ts";

/** P14.1 D9: a session's sandbox, as the request names it: a named sandbox (P5.1), or a provider and optionally one of its connections. */
export const SandboxRequest = z.union([
  z.strictObject({ id: SandboxId }),
  z.strictObject({ provider: z.enum(PROVIDERS), connection: ConnectionName.optional() }),
]);
export type SandboxRequest = z.infer<typeof SandboxRequest>;

export const ModelRow = ModelView.pick({ id: true, harness: true });
export type ModelRow = z.infer<typeof ModelRow>;

/** No usable connection. A turn that needs one fails with this reason before any sandbox is created (P8.1 D5). A conflict in a request. */
export class NoConnectionError extends ConflictError {}

/**
 * P8.1 D7: a named connection is used as it is, and must exist. With none named, the provider's only connection is used. Several
 * connections with none named is an error, so a key is never picked by chance.
 */
export async function resolveConnection(db: Db, org: string, provider: Provider, named: string | null): Promise<string> {
  const names = (await many(db, z.object({ name: z.string() }),
    "SELECT name FROM sandbox_connections WHERE org_id = $1 AND provider = $2", [org, provider])).map((row) => row.name);
  if (named !== null) {
    if (names.includes(named)) return named;
    throw new NoConnectionError(`no ${provider} connection named ${named}: run agentbase provider add ${provider} --name ${named}`);
  }
  if (names.length === 1) return names[0]!;
  throw new NoConnectionError(names.length === 0
    ? `no ${provider} connection: run agentbase provider add ${provider}`
    : `several ${provider} connections: name one with sandbox.connection`);
}

/**
 * P14.1 D3: where a session runs. The request names a sandbox; else the org's default provider; else the org's only provider
 * connection. A named sandbox is its record (P5.1), and a provider's connection is resolved now, so the session stores it.
 */
export async function resolveSandbox(db: Db, org: string, request?: SandboxRequest): Promise<Placement> {
  if (request && "id" in request) {
    const [record] = await many(db, z.object({ id: z.uuid() }),
      "SELECT id FROM machines WHERE org_id = $1 AND name = $2 AND state IS DISTINCT FROM 'destroyed'", [org, request.id]);
    if (!record) throw new NotFoundError(`no sandbox named ${request.id}: agentbase sandbox apply <file> first`);
    return { machine_id: record.id, provider: null, connection: null };
  }
  const provider = request?.provider ?? (await defaultProvider(db, org));
  if (provider) return { machine_id: null, provider, connection: await resolveConnection(db, org, provider, request?.connection ?? null) };

  const connections = await many(db, z.object({ provider: z.enum(PROVIDERS), name: z.string() }),
    "SELECT provider, name FROM sandbox_connections WHERE org_id = $1", [org]);
  const [only] = connections;
  if (connections.length === 1 && only) return { machine_id: null, provider: only.provider, connection: only.name };
  throw new NoConnectionError(connections.length === 0
    ? "no sandbox provider: run agentbase provider add <provider>"
    : "several sandbox connections and no default provider: run agentbase default-provider <provider>");
}

/** P14.1 D11: the model a session starts on: the one named, else the automation's, else the default row. An unknown or disabled id is refused. */
export async function resolveModel(db: Db, id: string | undefined): Promise<ModelRow> {
  const [row] = id === undefined
    ? await many(db, ModelRow, "SELECT id, harness FROM models WHERE is_default", [])
    : await many(db, ModelRow, "SELECT id, harness FROM models WHERE id = $1 AND enabled", [id]);
  if (!row) throw new ConflictError(`${id} is not an enabled model: agentbase models lists them`);
  return row;
}
