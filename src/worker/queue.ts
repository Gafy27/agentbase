// The message queue (P2.1 D1): claim, renew and end a turn. All of it is SQL on the messages row.

import { z } from "zod";
import { Connectors, HARNESSES, PROVIDERS } from "../agent-spec/index.ts";
import { HarnessSpec } from "../harness/spec.ts";
import { MachineState } from "../storage/entities.ts";
import { many, type Db } from "../storage/store.ts";

// The part of an automation's stored version a turn reads (P14.1 D7). Its model and sandbox are the session's, and its sandbox block
// is refused at apply, so none is read here. Absent instructions, permissions or connectors take their defaults (session/defaults.ts).
const Profile = z.object({
  instructions: HarnessSpec.shape.instructions.optional(),
  permissions: HarnessSpec.shape.permissions.optional(),
  connectors: Connectors.optional(), // P12.1 D13, P14.1 D5: a list narrows the connectors a turn wires in
});

/** A machine row as a turn reads it (P2.1 D4, P5.1 D1): its instance and the size it was created with. */
export const MachineRow = z.object({
  id: z.uuid(),
  provider: z.enum(PROVIDERS),
  provider_sandbox_id: z.string().nullable(),
  state: MachineState.nullable(),
  cpu: z.number().int().nullable(),
  memory_gib: z.number().int().nullable(),
  image: z.string().nullable(),
  connection: z.string().nullable(),
  org_id: z.uuid(),
});

/** A claimed message with what the runner needs: its session, its model and sandbox, and its automation if it has one. */
export const Turn = z.object({
  id: z.uuid(),
  text: z.string(),
  process_id: z.string().nullable(),
  log_path: z.string().nullable(),
  /** Claims so far, this one included. */
  attempts: z.number().int().positive(),
  session_id: z.uuid(),
  org_id: z.uuid(),
  harness_session_id: z.string().nullable(),
  user_id: z.uuid().nullable(),
  machine_id: z.uuid().nullable(),
  /** P5.1 D1: the session is on a named sandbox, which other sessions may share. Org connections only (P14.1 D5). */
  shared: z.boolean(),
  provider: z.enum(PROVIDERS).nullable(),
  connection: z.string().nullable(),
  model: z.string(),
  harness: z.enum(HARNESSES),
  profile: Profile.nullable(),
});
export type Turn = z.infer<typeof Turn>;
export type MachineRow = z.infer<typeof MachineRow>;

/**
 * Takes one pending message, or a running one whose lease expired. The row lock only lasts for this statement; the lease
 * protects the turn after it. Rows another worker is claiming right now are skipped.
 */
export async function claimTurn(db: Db, worker: string, leaseMs: number): Promise<Turn | null> {
  const [turn] = await many(db, Turn,
    `WITH c AS (
       UPDATE messages SET state = 'running', attempts = attempts + 1, lease_owner = $1, lease_expires_at = now() + $2::int * interval '1 millisecond'
       WHERE id = (
         SELECT id FROM messages
         WHERE state = 'pending' OR (state = 'running' AND lease_expires_at < now())
         ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING *)
     SELECT c.id, c.text, c.process_id, c.log_path, c.attempts, s.id AS session_id, s.org_id, s.harness_session_id, s.user_id,
            s.machine_id, mc.name IS NOT NULL AS shared, s.provider, s.connection, mo.id AS model, mo.harness, v.canonical AS profile
     FROM c JOIN sessions s ON s.id = c.session_id
            JOIN models mo ON mo.id = s.model
            LEFT JOIN agent_versions v ON v.id = s.agent_version_id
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
 * `session` only if it is still running (a stopped session stays stopped). A session that goes idle starts its machine's
 * idle clock, which is the machine's own timeout (P5.1 D5). The turn's model placeholder is deleted (P10.1 D8). Returns whether the session changed.
 */
export async function endTurn(
  db: Db, turn: Turn, worker: string, end: { message: "done" | "failed"; session: "idle" | "failed" },
): Promise<boolean> {
  const [row] = await many(db, z.object({ n: z.number().int() }),
    `WITH m AS (
       UPDATE messages SET state = $3::text, lease_owner = NULL WHERE id = $1 AND lease_owner = $2 AND state = 'running' RETURNING id, session_id),
     d AS (DELETE FROM model_tokens WHERE message_id IN (SELECT id FROM m)),
     s AS (
       UPDATE sessions SET status = $4::text WHERE id IN (SELECT session_id FROM m) AND status = 'running' RETURNING machine_id),
     u AS (
       UPDATE machines SET idle_at = now() + timeout_minutes * interval '1 minute'
       WHERE id IN (SELECT machine_id FROM s) AND $4::text = 'idle')
     SELECT count(*)::int AS n FROM s`,
    [turn.id, worker, end.message, end.session]);
  return row?.n === 1;
}
