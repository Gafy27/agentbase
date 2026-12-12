// The message queue (P2.1 D1): claim, renew and end a turn. All of it is SQL on the messages row.

import { z } from "zod";
import { HarnessName } from "../harness/spec.ts";
import { ProviderName } from "../sandbox/record.ts";
import { MachineState } from "../storage/entities.ts";
import { many, type Db } from "../storage/store.ts";

/** A machine row as a turn reads it (P2.1 D4, P5.1 D1): its instance and the size it was created with. */
export const MachineRow = z.object({
  id: z.uuid(),
  provider: ProviderName,
  provider_sandbox_id: z.string().nullable(),
  state: MachineState.nullable(),
  cpu: z.number().int().nullable(),
  memory_gib: z.number().int().nullable(),
  image: z.string().nullable(),
  connection: z.string().nullable(),
  org_id: z.uuid(),
});

/** A claimed message with what the runner needs: its session, its model and its sandbox. */
export const Turn = z.object({
  id: z.uuid(),
  text: z.string(),
  process_id: z.string().nullable(),
  log_path: z.string().nullable(),
  /** Claims so far, this one included. */
  attempts: z.number().int().positive(),
  session_id: z.uuid(),
  org_id: z.uuid(),
  /** P17.1 D4: the bot the session belongs to. Null for a session made without one. */
  bot_id: z.uuid().nullable(),
  harness_session_id: z.string().nullable(),
  /** P17.3 D5: the opening for a new epoch, sent with its first turn. Null when none is waiting. */
  brief: z.string().nullable(),
  user_id: z.uuid().nullable(),
  machine_id: z.uuid().nullable(),
  /** P5.1 D1: the session is on a named sandbox, which other sessions may share. Org connections only (P14.1 D5). */
  shared: z.boolean(),
  provider: ProviderName.nullable(),
  connection: z.string().nullable(),
  model: z.string(),
  harness: HarnessName,
});
export type Turn = z.infer<typeof Turn>;
export type MachineRow = z.infer<typeof MachineRow>;

/**
 * Takes one pending turn, or a running one whose lease expired, or a queued one whose session is idle (P17.3 D4: a queued
 * message the end of a turn did not promote). Interactive messages are never taken (P18.2 D3, L2). The row lock only lasts for this
 * statement; the lease protects the turn after it. Rows another worker is claiming right now are skipped.
 */
export async function claimTurn(db: Db, worker: string, leaseMs: number): Promise<Turn | null> {
  const [turn] = await many(db, Turn,
    `WITH c AS (
       UPDATE messages SET state = 'running', attempts = attempts + 1, lease_owner = $1, lease_expires_at = now() + $2::int * interval '1 millisecond'
       WHERE id = (
         SELECT m.id FROM messages m JOIN sessions p ON p.id = m.session_id
         WHERE m.kind = 'turn' AND (m.state = 'pending' OR (m.state = 'running' AND m.lease_expires_at < now()) OR (m.state = 'queued' AND p.status = 'idle'))
         ORDER BY m.created_at LIMIT 1 FOR UPDATE OF m SKIP LOCKED)
       RETURNING *),
     r AS (UPDATE sessions SET status = 'running' WHERE id IN (SELECT session_id FROM c) AND status = 'idle')
     SELECT c.id, c.text, c.process_id, c.log_path, c.attempts, s.id AS session_id, s.org_id, s.bot_id, s.harness_session_id, s.brief, s.user_id,
            s.machine_id, mc.name IS NOT NULL AS shared, s.provider, s.connection, mo.id AS model, mo.harness
     FROM c JOIN sessions s ON s.id = c.session_id
            JOIN models mo ON mo.id = s.model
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
 * idle clock, which is the machine's own timeout (P5.1 D5). The turn's model placeholder is deleted (P10.1 D8). P17.3 D4: when the
 * session would go idle and a message is queued, the oldest queued message becomes pending and the session stays running.
 * Returns whether the session changed. `expiredOnly` (P18.2 D5) ends the message only once its lease has run out, so a renewal that
 * arrives meanwhile is not undone.
 */
export async function endTurn(
  db: Db, messageId: string, owner: string, end: { message: "done" | "failed"; session: "idle" | "failed" }, expiredOnly = false,
): Promise<boolean> {
  const [row] = await many(db, z.object({ n: z.number().int() }),
    `WITH m AS (
       UPDATE messages SET state = $3::text, lease_owner = NULL
       WHERE id = $1 AND lease_owner = $2 AND state = 'running' AND (NOT $5::boolean OR lease_expires_at < now())
       RETURNING id, session_id),
     d AS (DELETE FROM model_tokens WHERE message_id IN (SELECT id FROM m)),
     p AS (
       UPDATE messages SET state = 'pending'
       WHERE id = (SELECT q.id FROM messages q WHERE q.session_id IN (SELECT session_id FROM m) AND q.state = 'queued' AND $4::text = 'idle'
                   ORDER BY q.created_at LIMIT 1)
       RETURNING id),
     s AS (
       UPDATE sessions SET status = $4::text WHERE id IN (SELECT session_id FROM m) AND status = 'running' AND NOT EXISTS (SELECT 1 FROM p)
       RETURNING machine_id),
     u AS (
       UPDATE machines SET idle_at = now() + timeout_minutes * interval '1 minute'
       WHERE id IN (SELECT machine_id FROM s) AND $4::text = 'idle')
     SELECT count(*)::int AS n FROM s`,
    [messageId, owner, end.message, end.session, expiredOnly]);
  return row?.n === 1;
}
