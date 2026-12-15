// Waiting on a provider: a snapshot being saved, an instance being started. A driver whose SDK has no wait of its own polls with this.

import { setTimeout as sleep } from "node:timers/promises";

/** The provider did not reach the state a driver waited for within its deadline. */
export class ProviderWaitError extends Error {}

/**
 * Calls `check` every `pollMs` until it gives a value, and returns that value. `check` throws to stop the wait (a failed build, for one).
 * Fails with ProviderWaitError once `timeoutMs` has passed.
 */
export async function waitFor<T>(what: string, check: () => Promise<T | undefined>, { timeoutMs, pollMs }: { timeoutMs: number; pollMs: number }): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() + pollMs > deadline) throw new ProviderWaitError(`${what} did not finish in ${timeoutMs / 1000}s`);
    await sleep(pollMs);
  }
}
