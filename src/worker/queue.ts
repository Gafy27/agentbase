// The message queue (P2.1 D1): claim, renew and end a turn. All of it is SQL on the messages row.

import { z } from "zod";
import { PROVIDERS, type SandboxSpec } from "../agent-spec/index.ts";
import { HarnessSpec } from "../harness/spec.ts";
import { MachineState } from "../storage/entities.ts";
import { many, type Db } from "../storage/store.ts";

// The part of a stored agent version a turn reads. Checked against the spec's own SandboxSpec.
const Spec = HarnessSpec.extend({
  sandbox: z.object({
    provider: z.enum(PROVIDERS),
    cpu: z.number().nullable(),
    memory_gib: z.number().nullable(),
    timeout_minutes: z.number().int(),
    image: z.string().nullable(),
  }) satisfies z.ZodType<SandboxSpec>,
});

/** A claimed message with what the runner needs: its session, agent spec and machine. */
export const Turn = z.object({
  id: z.uuid(),
  text: z.string(),
  process_id: z.string().nullable(),
  log_path: z.string().nullable(),
  session_id: z.uuid(),
  org_id: z.uuid(),
  harness_session_id: z.string().nullable(),
  user_id: z.uuid().nullable(),
  machine_id: z.uuid().nullable(),
  machine_state: MachineState.nullable(),
  provider_sandbox_id: z.string().nullable(),
  spec: Spec,
});
export type Turn = z.infer<typeof Turn>;

/**
 * Takes one pending message, or a running one whose lease expired. The row lock only lasts for this statement; the lease
 * protects the turn after it. Rows another worker is claiming right now are skipped.
 */
export async function claimTurn(db: Db, worker: string, leaseMs: number): Promise<Turn | null> {
  const [turn] = await many(db, Turn,
    `WITH c AS (
       UPDATE messages SET state = 'running', lease_owner = $1, lease_expires_at = now() + $2::int * interval '1 millisecond'
       WHERE id = (
         SELECT id FROM messages
         WHERE state = 'pending' OR (state = 'running' AND lease_expires_at < now())
         ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING *)
     SELECT c.id, c.text, c.process_id, c.log_path, s.id AS session_id, s.org_id, s.harness_session_id, s.user_id,
            mc.id AS machine_id, mc.state AS machine_state, mc.provider_sandbox_id, v.canonical AS spec
     FROM c JOIN sessions s ON s.id = c.session_id
            JOIN agent_versions v ON v.id = s.agent_version_id
            LEFT JOIN machines mc ON mc.id = s.machine_id`,
    [worker, leaseMs]);
  return turn ?? null;
}

/** Extends the lease and returns the session's status, or null when this worker no longer holds the lease. */
export async function renewLease(db: Db, messageId: string, worker: string, leaseMs: number): Promise<string | null> {
  const [row] = await many(db, z.object({ status: z.string() }),
    `UPDATE messages m SET lease_expires_at = now() + $3::int * interval '1 millisecond'
     FROM sessions s WHERE m.id = $1 AND m.lease_owner = $2 AND m.state = 'running' AND s.id = m.session_id
     RETURNING s.status`, [messageId, worker, leaseMs]);
  return row?.status ?? null;
}

/**
 * D2: the one conditional update that ends a turn. The message leaves 'running', and the session leaves 'running' for
 * `session` only if it is still running (a stopped session stays stopped). A session that goes idle starts its idle clock.
 * Returns whether the session changed.
 */
export async function endTurn(
  db: Db, turn: Turn, worker: string, end: { message: "done" | "failed"; session: "idle" | "failed" }, idleMinutes: number,
): Promise<boolean> {
  const [row] = await many(db, z.object({ n: z.number().int() }),
    `WITH m AS (
       UPDATE messages SET state = $3::text, lease_owner = NULL WHERE id = $1 AND lease_owner = $2 AND state = 'running' RETURNING session_id),
     s AS (
       UPDATE sessions SET status = $4::text WHERE id IN (SELECT session_id FROM m) AND status = 'running' RETURNING machine_id),
     u AS (
       UPDATE machines SET idle_at = now() + $5::int * interval '1 minute' WHERE id IN (SELECT machine_id FROM s) AND $4::text = 'idle')
     SELECT count(*)::int AS n FROM s`,
    [turn.id, worker, end.message, end.session, idleMinutes]);
  return row?.n === 1;
}
