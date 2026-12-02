// One turn (P2.1): make sure the session has a sandbox, start the harness once, copy its log into events by byte
// offset, and end the turn. Nothing lives only in this function's memory, so any worker can run it again after a crash.

import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { EventInput } from "../storage/entities.ts";
import { appendEvent, appendEvents, many, one, subscriptionFor, type Db } from "../storage/store.ts";
import type { Harness } from "../agent-spec/index.ts";
import { quote } from "../sandbox/adapter.ts";
import { open } from "../credentials/vault.ts";
import { SandboxGoneError, type Adapters, type SandboxAdapter } from "./ports.ts";
import { endTurn, renewLease, type Turn } from "./queue.ts";

/** Another worker holds the lease now. This one stops without touching anything. */
class LeaseLostError extends Error {}

export interface TurnConfig { worker: string; leaseMs: number; pollMs: number; secret: Buffer }

/**
 * P3.3 D4: the subscription a run uses. The provider is the one the harness talks to, and the variable is the one its CLI
 * reads the token from. Codex has no verified mapping yet (Q14), so its turns fail with that reason.
 */
const CREDENTIAL: Record<Harness, { provider: string; variable: string } | null> = {
  "claude-code": { provider: "anthropic", variable: "CLAUDE_CODE_OAUTH_TOKEN" },
  codex: null,
};

/** D4: the machine row is written before the sandbox, and the sandbox carries the row's id. Returns the provider's sandbox id. */
async function ensureMachine(db: Db, sandbox: SandboxAdapter, turn: Turn): Promise<string> {
  let { machine_id: id, machine_state: state, provider_sandbox_id: sandboxId } = turn;
  if (!id) {
    // One statement, so a machine row never exists without its session pointing at it.
    ({ machine_id: id } = await one(db, z.object({ machine_id: z.uuid() }),
      `WITH m AS (INSERT INTO machines (session_id, provider, base_image_tag, state) VALUES ($1, $2, $3, 'creating') RETURNING id)
       UPDATE sessions SET machine_id = (SELECT id FROM m) WHERE id = $1 RETURNING machine_id`,
      [turn.session_id, turn.spec.sandbox.provider, sandbox.imageTag]));
    state = "creating";
  }
  if (state === "creating") {
    // A crash after create and before the id was recorded left a tagged sandbox: adopt it rather than make a second.
    sandboxId = (await sandbox.list()).find((s) => s.tag === id)?.id ?? await sandbox.create(turn.spec.sandbox, id);
    await db.query("UPDATE machines SET provider_sandbox_id = $2, state = 'running' WHERE id = $1", [id, sandboxId]);
  } else if (state === "paused" && sandboxId) {
    await sandbox.resume(sandboxId);
    await db.query("UPDATE machines SET state = 'running' WHERE id = $1", [id]);
  }
  if (!sandboxId || state === "destroyed") throw new SandboxGoneError(`machine ${id} has no sandbox`);
  return sandboxId;
}

export async function runTurn(db: Db, adapters: Adapters, cfg: TurnConfig, turn: Turn): Promise<void> {
  const { run, sandbox: sandboxSpec } = turn.spec;
  const sandbox = adapters.sandboxes[sandboxSpec.provider];
  if (!sandbox) throw new Error(`sandbox provider ${sandboxSpec.provider} is not configured in this worker (set its API key)`);
  const harness = adapters.harnesses[run.harness];
  const emit = (e: EventInput) => appendEvent(db, turn.org_id, turn.session_id, { message_id: turn.id, ...e });
  const end = async (message: "done" | "failed", session: "idle" | "failed") => {
    if (await endTurn(db, turn, cfg.worker, { message, session }, sandboxSpec.timeout_minutes)) {
      await appendEvent(db, turn.org_id, turn.session_id, { kind: "session_status", payload: { status: session } });
    }
  };
  /** Extends the lease. Returns whether the session is still running (stopping it cancels the turn). */
  const stillRunning = async () => {
    const status = await renewLease(db, turn.id, cfg.worker, cfg.leaseMs);
    if (status === null) throw new LeaseLostError();
    return status === "running";
  };

  try {
    // P3.3 D4: no credential means the session fails before any sandbox is created.
    const credential = CREDENTIAL[run.harness];
    const sealed = credential && await subscriptionFor(db, turn.user_id, credential.provider);
    if (!credential || !sealed) {
      await emit({ kind: "turn_failed", payload: { reason: credential ? "no subscription: run agentbase login claude" : `${run.harness} has no credential yet (P3.3 Q14)` } });
      return await end("failed", "failed");
    }
    // STAND-IN (P3.3 D3): the token goes into the run's command line, so the sandbox's shell and process list can see it.
    // The model proxy replaces this; nothing else reads the token.
    const env = `${credential.variable}=${quote(open(cfg.secret, sealed))}`;

    const sandboxId = await ensureMachine(db, sandbox, turn);

    // D2, D3: the message row says whether the harness already started. A reattach reads the same log.
    let { process_id: pid, log_path: logPath } = turn;
    if (!pid || !logPath) {
      ({ pid, logPath } = await sandbox.start(sandboxId, `${env} ${harness.command(turn.spec, turn.text, turn.harness_session_id)}`, turn.id));
      await db.query("UPDATE messages SET process_id = $2, log_path = $3 WHERE id = $1 AND lease_owner = $4", [turn.id, pid, logPath, cfg.worker]);
    }

    // The next byte to read is the end of the last line already stored.
    let offset = (await one(db, z.object({ n: z.number().int() }),
      "SELECT coalesce(max(log_end), 0)::int AS n FROM events WHERE message_id = $1", [turn.id])).n;
    for (;;) {
      // The lease is renewed while the log is read, so the two calls overlap. Events are stored only after the lease held.
      const [running, { alive, chunk }] = await Promise.all([stillRunning(), sandbox.poll(sandboxId, pid, logPath, offset)]);
      if (!running) {
        await sandbox.kill(sandboxId, pid);
        await emit({ kind: "turn_failed", payload: { reason: "cancelled" } });
        return await end("failed", "failed");
      }
      // If the process had exited when it was polled, the chunk holds everything it wrote. A running one may be mid-line.
      const usable = alive ? chunk.lastIndexOf(10) + 1 : chunk.length;
      const batch: EventInput[] = [];
      for (let at = 0; at < usable;) {
        const newline = chunk.indexOf(10, at);
        const stop = newline < 0 ? usable : newline;
        const line = chunk.toString("utf8", at, stop);
        at = stop + 1;
        if (!line.trim()) continue;
        const parsed = harness.parse(line);
        if (!parsed) continue;
        batch.push({ message_id: turn.id, kind: parsed.kind, payload: parsed.payload, raw: line, log_end: offset + Math.min(at, usable) });
        if (parsed.harness_session_id) {
          await db.query("UPDATE sessions SET harness_session_id = $2 WHERE id = $1 AND harness_session_id IS NULL", [turn.session_id, parsed.harness_session_id]);
        }
      }
      await appendEvents(db, turn.org_id, turn.session_id, batch);
      offset += usable;
      if (!alive) break;
      await sleep(cfg.pollMs);
    }

    // The final result line decides the outcome. It is read from the stored events, so a worker that took over after the
    // line was stored reaches the same answer. A process that exits without one is a failed turn (P3.2 D6).
    const [final] = await many(db, z.object({ kind: z.string() }),
      "SELECT kind FROM events WHERE message_id = $1 AND kind IN ('turn_completed', 'turn_failed') LIMIT 1", [turn.id]);
    if (!final) await emit({ kind: "turn_failed", payload: { reason: "harness exited without a result" } });
    await end(final?.kind === "turn_completed" ? "done" : "failed", "idle");
  } catch (err) {
    if (err instanceof LeaseLostError) return;
    if (!(err instanceof SandboxGoneError)) throw err; // the lease runs out and another worker tries again
    await emit({ kind: "turn_failed", payload: { reason: err.message } });
    await end("failed", "failed");
  }
}
