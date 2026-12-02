// The two jobs that keep sandboxes honest. Both are safe to run in every worker at once.

import { z } from "zod";
import { PROVIDERS } from "../agent-spec/index.ts";
import { MachineState } from "../storage/entities.ts";
import { appendEvent, many, type Db } from "../storage/store.ts";
import type { Adapters } from "./ports.ts";

const Machine = z.object({
  id: z.uuid(),
  provider: z.enum(PROVIDERS),
  provider_sandbox_id: z.string().nullable(),
  state: MachineState,
  session_id: z.uuid(),
  org_id: z.uuid(),
  session_status: z.string(),
});

/** D5: pauses or stops the sandbox of every idle session whose idle time is up. Returns how many. */
export async function sweepIdle(db: Db, adapters: Adapters): Promise<number> {
  // Marked paused before the call, so a message that arrives meanwhile resumes it instead of racing the pause.
  const swept = await many(db, z.object({ provider: z.enum(PROVIDERS), provider_sandbox_id: z.string() }),
    `UPDATE machines m SET state = 'paused' FROM sessions s
     WHERE s.machine_id = m.id AND s.status = 'idle' AND m.state = 'running' AND m.idle_at < now()
     RETURNING m.provider, m.provider_sandbox_id`, []);
  for (const m of swept) {
    const sandbox = adapters.sandboxes[m.provider];
    if (!sandbox) throw new Error(`sandbox provider ${m.provider} is not configured in this worker; cannot pause its sandbox`);
    await sandbox.suspend(m.provider_sandbox_id);
  }
  return swept.length;
}

const liveMachines = (db: Db, provider: string) => many(db, Machine,
  `SELECT m.id, m.provider, m.provider_sandbox_id, m.state, s.id AS session_id, s.org_id, s.status AS session_status
   FROM machines m JOIN sessions s ON s.id = m.session_id WHERE m.provider = $1 AND m.state <> 'destroyed'`, [provider]);

/**
 * L1: a sandbox exists only if its machine row exists and is not destroyed. Destroys sandboxes that have no live row
 * and those whose session is over; fails sessions whose sandbox the provider lost. Returns how many it destroyed.
 */
export async function reconcile(db: Db, adapters: Adapters): Promise<number> {
  let destroyed = 0;
  for (const provider of PROVIDERS) {
    const sandbox = adapters.sandboxes[provider];
    if (!sandbox) continue; // not configured in this process: no sandbox of ours can be there
    // Rows are read before and after the listing. A sandbox in the listing has its row from before the listing, so the
    // later read never calls a new sandbox an orphan; the earlier read never calls a new row's sandbox lost.
    const before = await liveMachines(db, provider);
    const tagged = new Map((await sandbox.list()).map((s) => [s.tag, s.id]));
    const after = await liveMachines(db, provider);

    const rows = new Set(after.map((m) => m.id));
    for (const [tag, id] of tagged) if (!rows.has(tag)) { await sandbox.destroy(id); destroyed++; }

    for (const m of after.filter((m) => ["stopped", "failed"].includes(m.session_status))) {
      const id = tagged.get(m.id);
      if (id) { await sandbox.destroy(id); destroyed++; }
      await db.query("UPDATE machines SET state = 'destroyed' WHERE id = $1", [m.id]);
    }

    for (const m of before.filter((m) => m.provider_sandbox_id && !tagged.has(m.id))) {
      const [failed] = await many(db, z.object({ id: z.uuid() }),
        "UPDATE sessions SET status = 'failed' WHERE id = $1 AND status IN ('running', 'idle') RETURNING id", [m.session_id]);
      if (failed) await appendEvent(db, m.org_id, m.session_id, { kind: "session_status", payload: { status: "failed", reason: "sandbox lost" } });
    }
  }
  return destroyed;
}
