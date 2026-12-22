// The machines and provider keys the server keeps, read from its database and sealed with its key. Read-only: nothing here writes to the
// database, so the server's own state is the only state this module uses.

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { configOrDefault } from "../../src/cli/servers.ts";
import { Config } from "../../src/config.ts";
import { open } from "../../src/credentials/vault.ts";
import { DEFAULT_CONNECTION } from "../../src/sandbox/record.ts";
import { SandboxProviderName } from "../../src/sandbox/index.ts";

/** Where this tool keeps its locks and run dirs: the "ade" folder in the server's data dir. */
export const adeDir = (): string => join(Config.parse({}).dataDir, "ade");

/** A machine the server knows: the provider and the sandbox its record names. */
export const MachineRef = z.object({
  name: z.string(),
  provider: SandboxProviderName,
  sandboxId: z.string().min(1),
  connection: z.string().min(1),
  userId: z.string().min(1),
});
export type MachineRef = z.infer<typeof MachineRef>;

const Row = z.object({
  name: z.string(),
  provider: z.string(),
  provider_sandbox_id: z.string().nullable(),
  connection: z.string().nullable(),
  user_id: z.string(),
});

/** The server's database, opened read-only for one call. */
function withDb<T>(use: (db: DatabaseSync, sealKey: Buffer) => T): T {
  // The local database and its seal key are read from config.json, whichever server the CLI is signed in to.
  const config = configOrDefault();
  if (!config.dbFile || !config.sealKey) throw new Error("the server's config has no database or seal key: run agentbase init");
  const db = new DatabaseSync(config.dbFile, { readOnly: true });
  try {
    return use(db, Buffer.from(config.sealKey, "base64"));
  } finally {
    db.close();
  }
}

/** The machines that have a sandbox and are not destroyed. */
export function listMachines(): MachineRef[] {
  return withDb((db) => {
    const rows = z.array(Row).parse(
      db.prepare("SELECT name, provider, provider_sandbox_id, connection, user_id FROM machines WHERE state IS NOT 'destroyed' AND provider_sandbox_id IS NOT NULL ORDER BY name").all(),
    );
    return rows.map((r) => toRef(r));
  });
}

/** The machine with this name. Throws when there is none, or when it has no sandbox. */
export function machineNamed(name: string): MachineRef {
  const found = listMachines().find((m) => m.name === name);
  if (!found) throw new Error(`no machine named ${name} with a sandbox: the server's machines are ${listMachines().map((m) => m.name).join(", ") || "none"}`);
  return found;
}

/** The provider key the machine's connection holds, opened with the server's seal key. */
export function providerKeyOf(machine: MachineRef): string {
  return withDb((db, sealKey) => {
    const row = db
      .prepare("SELECT sealed FROM sandbox_connections WHERE user_id = ? AND provider = ? AND name = ?")
      .get(machine.userId, machine.provider, machine.connection);
    if (!row) throw new Error(`no ${machine.provider} key for ${machine.name}: connect the provider in agentbase first`);
    return open(sealKey, Buffer.from(z.instanceof(Uint8Array).parse(row.sealed)));
  });
}

function toRef(r: z.infer<typeof Row>): MachineRef {
  return MachineRef.parse({
    name: r.name,
    provider: r.provider,
    sandboxId: r.provider_sandbox_id,
    connection: r.connection ?? DEFAULT_CONNECTION,
    userId: r.user_id,
  });
}
