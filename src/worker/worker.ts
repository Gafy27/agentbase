// The worker process (P2.1): claim turns, run them, and keep idle and orphaned sandboxes in order.
// A worker holds no state, so run as many as needed. Adapters come from P3.1 and P3.2.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { processEnv } from "../gateway/config.ts";
import { registry } from "../gateway/registry.ts";
import { MemoryConfig } from "../memory/memory.ts";
import { EpochConfig } from "../memory/epochs.ts";
import { VaultKey } from "../credentials/vault.ts";
import type { Db } from "../storage/store.ts";
import { reconcile, sweepIdle, sweepInteractive } from "./maintenance.ts";
import type { Adapters } from "./ports.ts";
import { claimTurn } from "./queue.ts";
import { runTurn } from "./turn.ts";

const ms = (fallback: number) => z.number().int().positive().default(fallback);

export const WorkerConfig = processEnv("worker", {
  pollMs: ms(250),
  leaseMs: ms(30_000),
  sweepMs: ms(60_000),
  reconcileMs: ms(300_000),
  /** Opens the sandbox provider keys the turns use (src/credentials/vault.ts). */
  AGENTBASE_SECRET_KEY: VaultKey,
  /** Claims of one turn before an unexpected error fails it, rather than another worker trying again. */
  AGENTBASE_TURN_ATTEMPTS: z.coerce.number().int().positive().default(3),
  ...MemoryConfig.shape,
  ...EpochConfig.shape,
}, registry, (c, ctx) => {
  if (Number(c.leaseMs) < 3 * Number(c.pollMs)) ctx.addIssue({ code: "custom", message: "the lease must outlast a few polls, or a healthy turn loses it", path: ["leaseMs"] });
});

/** Starts the loops and returns a function that stops them, after the turn in progress. */
export function startWorker(db: Db, adapters: Adapters, input: unknown): () => Promise<void> {
  const cfg = WorkerConfig.parse(input);
  const turnCfg = { worker: randomUUID(), leaseMs: cfg.leaseMs, pollMs: cfg.pollMs, attempts: cfg.AGENTBASE_TURN_ATTEMPTS, secret: cfg.AGENTBASE_SECRET_KEY,
    modelProxyUrl: String(cfg.AGENTBASE_MODEL_PROXY_URL), tools: { env: cfg }, memory: cfg, context: cfg };
  const stop = new AbortController();

  const every = async (wait: number, job: () => Promise<unknown>) => {
    while (!stop.signal.aborted) {
      try { await job(); } catch (err) { console.error(err); }
      await sleep(wait, undefined, { signal: stop.signal }).catch(() => {});
    }
  };
  const loops = [
    every(cfg.pollMs, async () => {
      for (let turn; !stop.signal.aborted && (turn = await claimTurn(db, turnCfg.worker, cfg.leaseMs));) {
        console.log(`turn ${turn.id} of session ${turn.session_id}: attempt ${turn.attempts}`);
        await runTurn(db, adapters, turnCfg, turn);
      }
    }),
    every(cfg.sweepMs, () => Promise.all([sweepIdle(db, adapters, turnCfg.secret), sweepInteractive(db)])),
    every(cfg.reconcileMs, () => reconcile(db, adapters, turnCfg.secret)),
  ];
  return async () => { stop.abort(); await Promise.all(loops); };
}
