// One turn (P2.1): make sure the session has a sandbox, start the harness once, copy its log into events by byte
// offset, and end the turn. Nothing lives only in this function's memory, so any worker can run it again after a crash.

import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { maskKeys, type EventInput } from "../storage/entities.ts";
import { appendEvent, appendEvents, audit, dropQueued, many, one, payers, type Db } from "../storage/store.ts";
import { defaultSize } from "../sandbox/record.ts";
import { PROXIED } from "../harness/proxied.ts";
import { NoConnectionError, resolveConnection } from "../session/resolve.ts";
import { launchCommand, noPayerReason, planLaunch } from "../session/launch.ts";
import { BuildState, ImageBuildError } from "../sandbox/provision.ts";
import { payerFor } from "../credentials/credentials.ts";
import { buildLock, sandboxFor } from "./connections.ts";
import type { ToolSettings } from "./gateway.ts";
import { DeviceOfflineError, SandboxGoneError, type Adapters, type SandboxAdapter } from "./ports.ts";
import { endTurn, MachineRow, renewLease, type Turn } from "./queue.ts";
import { MemoryConfig, recordConversation } from "../memory/memory.ts";
import { EpochConfig, rotateAfterTurn } from "../memory/epochs.ts";

/** Another worker holds the lease now. This one stops without touching anything. */
class LeaseLostError extends Error {}

export interface TurnConfig {
  worker: string; leaseMs: number; pollMs: number; secret: Buffer;
  /** Claims of one turn before an unexpected error fails it (AGENTBASE_TURN_ATTEMPTS). */
  attempts: number;
  /** P10.1 D1: where sandboxes reach the model proxy. */
  modelProxyUrl: string;
  /** P12.1: where the tool connectors are reached, and the App's identity for commit authorship. */
  tools: ToolSettings;
  /** P17.2: the memory budgets, and where the memory tools are reached (unset: no memory tools). */
  memory: MemoryConfig;
  /** P17.3: the rotation share and the queue cap. */
  context: EpochConfig;
}

/** What the session is told while its first sandbox waits for the base image (P6.1). */
const IMAGE_NOTICE: Record<BuildState, string> = {
  waiting: "another worker is building the base image, a few minutes",
  building: "building the base image, a few minutes",
};

const MACHINE = "id, provider, provider_sandbox_id, state, cpu, memory_gib, image, connection, org_id";

/**
 * D2, D3, P5.1 D1, P14.1 D1: the machine a turn runs on. A session on a named sandbox has that record's machine. Any other session
 * gets its own, made from the provider and connection the session stored, at the provider's default size. The machine row is written
 * with its session in one statement, so no machine row exists without its session.
 */
async function machineFor(db: Db, turn: Turn): Promise<MachineRow> {
  if (turn.machine_id) return one(db, MachineRow, `SELECT ${MACHINE} FROM machines WHERE id = $1`, [turn.machine_id]);
  if (!turn.provider) throw new NoConnectionError("this session has no sandbox: start it again"); // a session always stores one (P14.1 D3)
  const { cpu, memory_gib, timeout_minutes } = defaultSize(turn.provider);
  return one(db, MachineRow,
    `WITH m AS (
       INSERT INTO machines (org_id, session_id, provider, state, cpu, memory_gib, timeout_minutes, connection)
       SELECT org_id, id, $2, 'creating', $3, $4, $5, $6 FROM sessions WHERE id = $1 RETURNING *),
     s AS (UPDATE sessions SET machine_id = (SELECT id FROM m) WHERE id = $1)
     SELECT ${MACHINE} FROM m`,
    [turn.session_id, turn.provider, cpu, memory_gib, timeout_minutes, turn.connection]);
}

/**
 * D3, P8.1 D5: the machine's instance exists and is running. Returns the adapter built from the machine's connection and the
 * provider's sandbox id. The connection is chosen once, when the instance is created, and the machine keeps it. `announce`
 * tells the session about a wait for the base image (P6.1), which the first sandbox on a connection may need.
 */
async function ensureMachine(db: Db, adapters: Adapters, cfg: TurnConfig, turn: Turn, announce: (text: string) => Promise<unknown>): Promise<{ sandbox: SandboxAdapter; sandboxId: string }> {
  const row = await machineFor(db, turn);
  if (row.state === "destroyed") throw new SandboxGoneError(`machine ${row.id} has no sandbox`);
  const connection = await resolveConnection(db, row.org_id, row.provider, row.connection);
  const sandbox = await sandboxFor(db, adapters, cfg.secret, row.org_id, row.provider, connection);
  if (row.state === null || row.state === "creating") {
    // A crash after create and before the id was recorded left a tagged sandbox: adopt it rather than make a second.
    await db.query("UPDATE machines SET state = 'creating', connection = $2 WHERE id = $1", [row.id, connection]);
    let sandboxId = (await sandbox.list()).find((s) => s.tag === row.id)?.id;
    if (!sandboxId) {
      // A build takes minutes and the lease seconds, so the lease is renewed meanwhile.
      const beat = setInterval(() => void renewLease(db, turn.id, cfg.worker, cfg.leaseMs).catch(console.error), cfg.leaseMs / 3);
      try {
        await sandbox.ensureImage?.(row, buildLock(db, row.org_id, row.provider, connection), async (state) => { await announce(IMAGE_NOTICE[state]); });
      } finally {
        clearInterval(beat);
      }
      sandboxId = await sandbox.create(row, row.id);
    }
    await db.query("UPDATE machines SET provider_sandbox_id = $2, state = 'running', base_image_tag = $3 WHERE id = $1", [row.id, sandboxId, row.image ?? sandbox.imageTag]);
    return { sandbox, sandboxId };
  }
  if (row.provider_sandbox_id === null) throw new SandboxGoneError(`machine ${row.id} has no sandbox`);
  if (row.state === "paused") {
    await sandbox.resume(row.provider_sandbox_id);
    await db.query("UPDATE machines SET state = 'running' WHERE id = $1", [row.id]);
  }
  return { sandbox, sandboxId: row.provider_sandbox_id };
}

export async function runTurn(db: Db, adapters: Adapters, cfg: TurnConfig, turn: Turn): Promise<void> {
  const harness = adapters.harnesses[turn.harness];
  const emit = (e: EventInput) => appendEvent(db, turn.org_id, turn.session_id, { message_id: turn.id, ...e });
  const end = async (message: "done" | "failed", session: "idle" | "failed") => {
    // P17.2 D2: the conversation row is written from the stored events before the turn is marked ended, so a re-run writes the same row.
    await recordConversation(db, turn.id);
    if (await endTurn(db, turn.id, cfg.worker, { message, session })) {
      await appendEvent(db, turn.org_id, turn.session_id, { kind: "session_status", payload: { status: session } });
      if (session === "failed") await dropQueued(db, turn.org_id, turn.session_id, "failed"); // a failed session takes no queued message (P17.3 D4)
    }
    await rotateAfterTurn(db, cfg.context, turn.session_id); // P17.3 D2: after the turn, before any queued message runs
  };
  /** Extends the lease. Returns whether the session is still running (stopping it cancels the turn). */
  const stillRunning = async () => {
    const status = await renewLease(db, turn.id, cfg.worker, cfg.leaseMs);
    if (status === null) throw new LeaseLostError();
    return status === "running";
  };

  try {
    // A turn of a session stopped while it waited is ended before any provider call, so it never holds a worker.
    // A harness it already started is ended with the session's sandbox (P5.1: a shared one keeps running until it exits).
    if (!(await stillRunning())) return await end("failed", "failed");
    // P3.3 D4: no credential means the session fails before any sandbox is created.
    const proxied = PROXIED[turn.harness];
    const userId = turn.user_id;
    const refusal = async (reason: string) => {
      await emit({ kind: "turn_failed", payload: { reason } });
      await end("failed", "failed");
    };
    if (!proxied) return await refusal(`${turn.harness} has no model credential yet: it needs an OpenAI API key (P10.1 D6)`);
    // P9.1 D3: the sender's subscription pays when they have one, else the org's key, else the turn fails here.
    const payer = payerFor(await payers(db, turn.org_id, userId, proxied.provider));
    if (!payer) {
      return await refusal(noPayerReason(proxied.provider));
    }
    await audit(db, turn.org_id, userId, "turn.paid_by", turn.id, { payer });

    const { sandbox, sandboxId } = await ensureMachine(db, adapters, cfg, turn,
      (reason) => emit({ kind: "session_status", payload: { status: "running", reason } }));

    // D2, D3: the message row says whether the harness already started. A reattach reads the same log.
    let { process_id: pid, log_path: logPath } = turn;
    if (!pid || !logPath) {
      // P18.1 D6: the launch is planned where the harness starts. A reattach mints no placeholders (L2).
      const plan = await planLaunch(db, cfg, {
        org: turn.org_id, session: turn.session_id, message: turn.id, user: turn.user_id, harness: turn.harness, model: turn.model,
        bot: turn.bot_id, shared: turn.shared, text: turn.text, brief: turn.brief, harness_session_id: turn.harness_session_id,
      });
      // P14.1 D5: the notice is posted once, when the harness starts, not again when a crashed turn is picked up.
      if (plan.notices.length > 0) await emit({ kind: "session_status", payload: { status: "running", reason: `connections: ${plan.notices.join("; ")}` } });
      // P12.1 D4, P14.1 D5: a turn takes the sender's connections, and each connection's own access (P17.1 D2).
      if (plan.audit.connections.length) await audit(db, turn.org_id, userId, "turn.connections", turn.id, plan.audit);
      ({ pid, logPath } = await sandbox.start(sandboxId,
        launchCommand(harness, plan, { mode: "turn", prompt: plan.prompt, resumeId: turn.harness_session_id }), turn.id));
      // The brief is sent once: it is cleared in the same statement that records the harness as started.
      await db.query(`WITH m AS (UPDATE messages SET process_id = $2, log_path = $3 WHERE id = $1 AND lease_owner = $4 RETURNING session_id)
        UPDATE sessions SET brief = NULL WHERE id IN (SELECT session_id FROM m)`, [turn.id, pid, logPath, cfg.worker]);
    }

    // The next byte to read is the end of the last line already stored.
    let offset = (await one(db, z.object({ n: z.number().int() }),
      "SELECT coalesce(max(log_end), 0)::int AS n FROM events WHERE message_id = $1", [turn.id])).n;
    let context: number | undefined; // P17.3 D2: the input of the last model call in the log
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
        const line = maskKeys(chunk.toString("utf8", at, stop));
        at = stop + 1;
        if (!line.trim()) continue;
        context = harness.contextTokens?.(line) ?? context;
        const parsed = harness.parse(line);
        if (!parsed) continue;
        batch.push({ message_id: turn.id, kind: parsed.kind, payload: parsed.payload, raw: line, log_end: offset + Math.min(at, usable) });
        if (parsed.harness_session_id) {
          await db.query("UPDATE sessions SET harness_session_id = $2 WHERE id = $1 AND harness_session_id IS NULL", [turn.session_id, parsed.harness_session_id]);
        }
      }
      await appendEvents(db, turn.org_id, turn.session_id, batch);
      if (context !== undefined) await db.query("UPDATE sessions SET context_tokens = $2 WHERE id = $1", [turn.session_id, context]);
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
    // P16.1 D5: an offline device fails the message but leaves the session usable, since its files are intact on the computer.
    const offline = err instanceof DeviceOfflineError;
    const known = offline || err instanceof SandboxGoneError || err instanceof NoConnectionError || err instanceof ImageBuildError;
    if (!known && turn.attempts < cfg.attempts) throw err; // the lease runs out and another worker tries again
    const reason = err instanceof Error ? err.message : String(err);
    // An error that kept coming back (a provider quota, a call that timed out) fails this turn only: the session stays usable.
    await emit({ kind: "turn_failed", payload: { reason: known ? reason : `gave up after ${turn.attempts} attempts: ${reason}` } });
    await end("failed", offline || !known ? "idle" : "failed");
  }
}
