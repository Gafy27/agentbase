// One turn (P2.1): make sure the session has a sandbox, start the harness once, copy its log into events by byte
// offset, and end the turn. Nothing lives only in this function's memory, so any worker can run it again after a crash.

import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { maskKeys, type EventInput } from "../storage/entities.ts";
import { appendEvent, appendEvents, audit, many, mintPlaceholder, one, payers, type Db } from "../storage/store.ts";
import { defaultSize, type Harness } from "../agent-spec/index.ts";
import { DEFAULT_CONNECTORS, DEFAULT_INSTRUCTIONS, DEFAULT_PERMISSIONS } from "../session/defaults.ts";
import type { ToolServer } from "../gateway/definition.ts";
import { NoConnectionError, resolveConnection } from "../session/resolve.ts";
import { quote } from "../sandbox/adapter.ts";
import { BuildState, ImageBuildError } from "../sandbox/provision.ts";
import { payerFor, type ProxiedProvider } from "../credentials/credentials.ts";
import type { HarnessSpec } from "../harness/spec.ts";
import { buildLock, sandboxFor } from "./connections.ts";
import { mergeEnv, planTools, toolEnv, toolServers, withServers, type ToolSettings } from "./gateway.ts";
import { DeviceOfflineError, SandboxGoneError, type Adapters, type SandboxAdapter } from "./ports.ts";
import { endTurn, MachineRow, renewLease, type Turn } from "./queue.ts";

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
}

/**
 * P10.1 D5: what a harness gets instead of a credential: the provider it talks to, and the environment that points it at the
 * model proxy with a placeholder. Codex has no mapping until an OpenAI API key can be stored (D6), so its turns fail with that reason.
 */
const PROXIED: Record<Harness, { provider: ProxiedProvider; env: (proxyUrl: string, placeholder: string) => Record<string, string> } | null> = {
  "claude-code": {
    provider: "anthropic",
    env: (url, placeholder) => ({ ANTHROPIC_BASE_URL: url, CLAUDE_CODE_OAUTH_TOKEN: placeholder, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }),
  },
  codex: null,
};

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

/** P14.1 D2, D7: what the harness runs: the automation's instructions and permissions where it sets them, the defaults where it does not. */
function harnessSpec(turn: Turn): HarnessSpec {
  return {
    run: { harness: turn.harness, model: { id: turn.model } },
    instructions: turn.profile?.instructions ?? DEFAULT_INSTRUCTIONS,
    mcp_servers: [],
    permissions: turn.profile?.permissions ?? DEFAULT_PERMISSIONS,
  };
}

export async function runTurn(db: Db, adapters: Adapters, cfg: TurnConfig, turn: Turn): Promise<void> {
  const spec = harnessSpec(turn);
  const harness = adapters.harnesses[turn.harness];
  const emit = (e: EventInput) => appendEvent(db, turn.org_id, turn.session_id, { message_id: turn.id, ...e });
  const end = async (message: "done" | "failed", session: "idle" | "failed") => {
    if (await endTurn(db, turn, cfg.worker, { message, session })) {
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
      return await refusal(`no subscription or org key: run agentbase login claude, or ask an owner or admin to add the org's ${proxied.provider} key`);
    }
    await audit(db, turn.org_id, userId, "turn.paid_by", turn.id, { payer });
    // P12.1 D4, D5, P14.1 D5: the connections are chosen before any sandbox exists. One that is missing is skipped and named.
    // A turn with no automation connectors takes the GitHub connection's own access (write when the connection is write).
    const { planned: tools, notices } = await planTools(db, cfg.tools, turn.profile?.connectors ?? DEFAULT_CONNECTORS, turn.org_id, userId,
      turn.shared, turn.profile?.connectors === undefined);

    const { sandbox, sandboxId } = await ensureMachine(db, adapters, cfg, turn,
      (reason) => emit({ kind: "session_status", payload: { status: "running", reason } }));

    // D2, D3: the message row says whether the harness already started. A reattach reads the same log.
    let { process_id: pid, log_path: logPath } = turn;
    if (!pid || !logPath) {
      // P14.1 D5: the notice is posted once, when the harness starts, not again when a crashed turn is picked up.
      if (notices.length > 0) await emit({ kind: "session_status", payload: { status: "running", reason: `connections: ${notices.join("; ")}` } });
      // P10.1 D3: the sandbox gets a placeholder for this message and the proxy's address, never the credential.
      // P10.1 D3, P12.1 D3: each connector gets its own placeholder for this message. The environment never holds a credential.
      const vars: Record<string, string> = { ...proxied.env(cfg.modelProxyUrl, await mintPlaceholder(db, turn.id, userId, proxied.provider)) };
      const servers: ToolServer[] = [];
      for (const tool of tools) {
        const placeholder = await mintPlaceholder(db, turn.id, userId, tool.name, tool.connection.id, tool.scope);
        mergeEnv(vars, toolEnv(tool, placeholder));
        servers.push(...toolServers(tool, placeholder));
      }
      const run = withServers(spec, servers);
      if (tools.length) {
        await audit(db, turn.org_id, userId, "turn.connections", turn.id, {
          connections: tools.map((t) => ({ connector: t.name, connection: t.connection.id, scope: t.connection.user_id ? "personal" : "org" })),
        });
      }
      const env = Object.entries(vars).map(([name, value]) => `${name}=${quote(value)}`).join(" ");
      ({ pid, logPath } = await sandbox.start(sandboxId, `${env} ${harness.command(run, turn.text, turn.harness_session_id)}`, turn.id));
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
        const line = maskKeys(chunk.toString("utf8", at, stop));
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
