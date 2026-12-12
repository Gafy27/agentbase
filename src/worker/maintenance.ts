// The two jobs that keep sandboxes honest. Both are safe to run in every worker at once.

import { z } from "zod";
import { PROVIDERS, type Provider } from "../sandbox/record.ts";
import { MachineState } from "../storage/entities.ts";
import { allConnections, appendEvent, many, type Db } from "../storage/store.ts";
import { resolveConnection } from "../session/resolve.ts";
import { sandboxFor } from "./connections.ts";
import { endTurn } from "./queue.ts";
import type { Adapters } from "./ports.ts";

const Machine = z.object({
  id: z.uuid(),
  org_id: z.uuid(),
  provider: z.enum(PROVIDERS),
  connection: z.string().nullable(),
  provider_sandbox_id: z.string().nullable(),
  state: MachineState.nullable(),
  session_status: z.string().nullable(),
});

/** D5: pauses or stops the sandbox of every machine whose idle time is up and none of whose sessions is running. Returns how many. */
export async function sweepIdle(db: Db, adapters: Adapters, secret: Buffer): Promise<number> {
  // Marked paused before the call, so a message that arrives meanwhile resumes it instead of racing the pause.
  const swept = await many(db, z.object({
    org_id: z.uuid(), provider: z.enum(PROVIDERS), connection: z.string().nullable(), provider_sandbox_id: z.string(),
  }),
    `UPDATE machines m SET state = 'paused'
     WHERE m.state = 'running' AND m.idle_at < now()
       AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.machine_id = m.id AND s.status = 'running')
     RETURNING m.org_id, m.provider, m.connection, m.provider_sandbox_id`, []);
  for (const m of swept) {
    const connection = await resolveConnection(db, m.org_id, m.provider, m.connection);
    await (await sandboxFor(db, adapters, secret, m.org_id, m.provider, connection)).suspend(m.provider_sandbox_id);
  }
  return swept.length;
}

/**
 * P18.2 D5: ends every interactive session whose lease ran out, so a lost CLI leaves no placeholder working (L1). The session goes
 * idle, as it does when its CLI ends it. Returns how many sessions it ended.
 */
export async function sweepInteractive(db: Db): Promise<number> {
  const lost = await many(db, z.object({ id: z.uuid(), owner: z.string() }),
    "SELECT id, lease_owner AS owner FROM messages WHERE kind = 'interactive' AND state = 'running' AND lease_expires_at < now()", []);
  let ended = 0;
  for (const m of lost) if (await endTurn(db, m.id, m.owner, { message: "done", session: "idle" }, true)) ended++;
  return ended;
}

const liveMachines = (db: Db, provider: Provider) => many(db, Machine,
  `SELECT m.id, m.org_id, m.provider, m.connection, m.provider_sandbox_id, m.state, s.status AS session_status
   FROM machines m LEFT JOIN sessions s ON s.id = m.session_id
   WHERE m.provider = $1 AND m.state IS DISTINCT FROM 'destroyed'`, [provider]);

const FINISHED = ["stopped", "failed"];

/**
 * L1: a sandbox exists only if its machine row exists and is not destroyed. Each connection's listing is checked against
 * the rows of its machines: it destroys sandboxes that have no live row and those whose session is over, and fails sessions
 * whose sandbox the provider lost. Returns how many it destroyed.
 */
export async function reconcile(db: Db, adapters: Adapters, secret: Buffer): Promise<number> {
  let destroyed = 0;
  for (const c of await allConnections(db)) {
    const sandbox = await sandboxFor(db, adapters, secret, c.org, c.provider, c.name);
    // Rows are read before and after the listing. A sandbox in the listing has its row from before the listing, so the
    // later read never calls a new sandbox an orphan; the earlier read never calls a new row's sandbox lost.
    const before = await liveMachines(db, c.provider);
    const tagged = new Map((await sandbox.list()).map((s) => [s.tag, s.id]));
    const after = await liveMachines(db, c.provider);
    const mine = (ms: z.infer<typeof Machine>[]) => ms.filter((m) => m.org_id === c.org && m.connection === c.name);

    const rows = new Set(after.map((m) => m.id));
    for (const [tag, id] of tagged) if (!rows.has(tag)) { await sandbox.destroy(id); destroyed++; }

    // A session's own machine goes with the session (D6). A named sandbox has no session, so only its delete ends it.
    for (const m of mine(after).filter((m) => FINISHED.includes(m.session_status ?? ""))) {
      const id = tagged.get(m.id);
      if (id) { await sandbox.destroy(id); destroyed++; }
      await db.query("UPDATE machines SET state = 'destroyed' WHERE id = $1", [m.id]);
    }

    // The provider lost the instance: every session still on it fails (P5.1 D5).
    for (const m of mine(before).filter((m) => m.provider_sandbox_id && !tagged.has(m.id))) {
      const failed = await many(db, z.object({ id: z.uuid(), org_id: z.uuid() }),
        "UPDATE sessions SET status = 'failed' WHERE machine_id = $1 AND status IN ('running', 'idle') RETURNING id, org_id", [m.id]);
      for (const s of failed) await appendEvent(db, s.org_id, s.id, { kind: "session_status", payload: { status: "failed", reason: "sandbox lost" } });
    }
  }
  // A machine that never got a connection has no sandbox, but its finished session still ends it.
  await db.query(
    `UPDATE machines m SET state = 'destroyed' FROM sessions s
     WHERE s.id = m.session_id AND m.connection IS NULL AND m.state IS DISTINCT FROM 'destroyed' AND s.status IN ('stopped', 'failed')`);
  return destroyed;
}
