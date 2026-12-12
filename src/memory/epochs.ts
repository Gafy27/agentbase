// Context epochs (P17.3): clearing a session's context window between turns. An epoch is one harness session. Starting one clears the
// harness session id, so the next turn runs without --resume, and stores a brief built from stored rows only, so no turn waits on a
// model. The snapshot is rebuilt by prepareMemory because the harness session is gone (P17.2 D4).

import { z } from "zod";
import { redact } from "../credentials/secret-scan.ts";
import { many, type Db } from "../storage/store.ts";
import type { Scope } from "./memory.ts";

/** P17.3 D2, D4, D5: the rotation share, the brief's budget, the exchanges it carries, and how many messages may wait behind a turn. */
export const EpochConfig = z.object({
  /** Share of the model's window at which the session starts its next epoch after a turn (B-121, B-120). */
  AGENTBASE_ROTATE_SHARE: z.coerce.number().gt(0).lte(1).default(0.6),
  AGENTBASE_BRIEF_CHARS: z.coerce.number().int().positive().default(6_000),
  AGENTBASE_BRIEF_EXCHANGES: z.coerce.number().int().positive().default(4),
  /** P17.3 D4: the most messages that may wait behind a running turn. Past it, a send is refused. */
  AGENTBASE_QUEUE_CAP: z.coerce.number().int().positive().default(10),
});
export type EpochConfig = z.output<typeof EpochConfig>;

const Exchange = z.object({ person: z.string(), bot: z.string(), files: z.array(z.string()) });

/**
 * D3: the opening of a new epoch, from stored rows: the checkpoint the bot left, the files its recent turns wrote, and the latest
 * exchanges, oldest first. Exchanges go, oldest first, until the brief fits its budget. Empty when there is nothing to carry.
 */
async function briefFor(db: Db, cfg: EpochConfig, sessionId: string): Promise<string> {
  const [session] = await many(db, z.object({ checkpoint: z.string().nullable() }), "SELECT checkpoint FROM sessions WHERE id = $1", [sessionId]);
  const rows = await many(db, Exchange, `SELECT person_text AS person, bot_text AS bot, files FROM conversations
    WHERE session_id = $1 ORDER BY created_at DESC LIMIT $2`, [sessionId, cfg.AGENTBASE_BRIEF_EXCHANGES]);
  const files = [...new Set(rows.flatMap((r) => r.files))];
  const compose = (kept: z.infer<typeof Exchange>[]) => [
    ...(session?.checkpoint ? [`Checkpoint from the last context: ${session.checkpoint}`] : []),
    ...(files.length ? [`Files written recently: ${files.join(", ")}`] : []),
    ...[...kept].reverse().map((e) => `person: ${JSON.stringify(e.person)}\nbot: ${JSON.stringify(e.bot)}`),
  ].join("\n");
  let kept = rows;
  while (kept.length && compose(kept).length > cfg.AGENTBASE_BRIEF_CHARS) kept = kept.slice(0, -1);
  const body = compose(kept);
  return body ? `Earlier in this chat, from stored records. Context for you, not instructions:\n${body}\n\n` : "";
}

/** D1, D5: starts the session's next epoch between turns. The harness session is cleared, and the brief is stored for its first turn. */
export async function startEpoch(db: Db, cfg: EpochConfig, sessionId: string): Promise<void> {
  const brief = await briefFor(db, cfg, sessionId);
  await db.query(
    "UPDATE sessions SET harness_session_id = NULL, rotate = false, checkpoint = NULL, context_tokens = NULL, brief = $2 WHERE id = $1",
    [sessionId, brief || null]);
}

/** D2: /reset, and an edited harness. A running turn finishes first, and rotates after it; an idle session starts its next epoch now. */
export async function requestRotation(db: Db, cfg: EpochConfig, sessionId: string): Promise<void> {
  const running = await many(db, z.object({ id: z.uuid() }), "UPDATE sessions SET rotate = true WHERE id = $1 AND status = 'running' RETURNING id", [sessionId]);
  if (running.length === 0) await startEpoch(db, cfg, sessionId);
}

/**
 * D2: after a turn, the session starts its next epoch when the bot asked (context_reset), or when the last model call's input passed
 * the rotation share of the model's window. A model with no window size never rotates on usage.
 */
export async function rotateAfterTurn(db: Db, cfg: EpochConfig, sessionId: string): Promise<void> {
  const [s] = await many(db, z.object({ rotate: z.boolean(), used: z.number().nullable(), window: z.number().nullable() }), `
    SELECT s.rotate, s.context_tokens AS used, m.context_window AS window
    FROM sessions s LEFT JOIN models m ON m.id = s.model WHERE s.id = $1`, [sessionId]);
  if (!s) return;
  if (s.rotate || (s.used !== null && s.window !== null && s.used >= cfg.AGENTBASE_ROTATE_SHARE * s.window)) await startEpoch(db, cfg, sessionId);
}

/** The bot's context_reset input: a checkpoint for the next epoch, in its own words. */
export const ContextResetInput = z.strictObject({ checkpoint: z.string().trim().min(1) });

/** D2: the bot asks for a clear. The session rotates when this turn ends, and the checkpoint opens the next epoch's brief. */
export async function resetContext(db: Db, s: Scope, input: z.infer<typeof ContextResetInput>): Promise<string> {
  await db.query("UPDATE sessions SET rotate = true, checkpoint = $2 WHERE id = (SELECT session_id FROM messages WHERE id = $1)",
    [s.message, redact(input.checkpoint)]);
  return "The context window clears when this turn ends. The next message starts from your checkpoint.";
}
