// The worker process (P2.1): claim turns, run them, and keep idle and orphaned sandboxes in order.
// A worker holds no state, so run as many as needed. Adapters come from P3.1 and P3.2.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { SubscriptionUsers } from "../credentials/credentials.ts";
import { VaultKey } from "../credentials/vault.ts";
import type { Db } from "../storage/store.ts";
import { reconcile, sweepIdle } from "./maintenance.ts";
import type { Adapters } from "./ports.ts";
import { claimTurn } from "./queue.ts";
import { runTurn } from "./turn.ts";

const ms = (fallback: number) => z.number().int().positive().default(fallback);

export const WorkerConfig = z.object({
  pollMs: ms(250),
  leaseMs: ms(30_000),
  sweepMs: ms(60_000),
  reconcileMs: ms(300_000),
  /** Opens the sandbox provider keys the turns use (src/credentials/vault.ts). */
  AGENTBASE_SECRET_KEY: VaultKey,
  /** P10.1 D1: the address sandboxes send model requests to. */
  AGENTBASE_MODEL_PROXY_URL: z.url(),
  AGENTBASE_SUBSCRIPTION_USERS: SubscriptionUsers,
}).refine((c) => c.leaseMs >= 3 * c.pollMs, "the lease must outlast a few polls, or a healthy turn loses it");

/** Starts the loops and returns a function that stops them, after the turn in progress. */
export function startWorker(db: Db, adapters: Adapters, input: z.input<typeof WorkerConfig>): () => Promise<void> {
  const cfg = WorkerConfig.parse(input);
  const turnCfg = { worker: randomUUID(), leaseMs: cfg.leaseMs, pollMs: cfg.pollMs, secret: cfg.AGENTBASE_SECRET_KEY,
    modelProxyUrl: cfg.AGENTBASE_MODEL_PROXY_URL, subscriptionUsers: cfg.AGENTBASE_SUBSCRIPTION_USERS };
  const stop = new AbortController();

  const every = async (wait: number, job: () => Promise<unknown>) => {
    while (!stop.signal.aborted) {
      try { await job(); } catch (err) { console.error(err); }
      await sleep(wait, undefined, { signal: stop.signal }).catch(() => {});
    }
  };
  const loops = [
    every(cfg.pollMs, async () => {
      for (let turn; !stop.signal.aborted && (turn = await claimTurn(db, turnCfg.worker, cfg.leaseMs));) await runTurn(db, adapters, turnCfg, turn);
    }),
    every(cfg.sweepMs, () => sweepIdle(db, adapters, turnCfg.secret)),
    every(cfg.reconcileMs, () => reconcile(db, adapters, turnCfg.secret)),
  ];
  return async () => { stop.abort(); await Promise.all(loops); };
}
