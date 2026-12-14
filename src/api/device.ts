// The device side of the API (docs/device-sandboxes.md). A device's daemon long-polls for a command, runs it, and posts the result back.
// The token is shown once when the machine is created; only its SHA-256 is stored (src/storage/store.ts).

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { RANDOM_BYTES } from "../config.ts";

export const DeviceJob = z.object({ id: z.uuid(), command: z.string() });
export type DeviceJob = z.infer<typeof DeviceJob>;
export const DeviceResult = z.strictObject({ id: z.uuid(), exit: z.number().int(), stdout: z.string() });
export type DeviceResult = z.infer<typeof DeviceResult>;
export interface DeviceOutput { exit: number; stdout: string }

export const newDeviceToken = (): string => randomBytes(RANDOM_BYTES).toString("base64url");
export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

interface Answer { machine: string; settle: (out: DeviceOutput) => void }

/**
 * The commands waiting for each device and the callers waiting for their results. It lives in memory: a command in flight is lost when
 * the service restarts. One poll per device at a time; a second poll takes over the wait.
 */
export class DeviceHub {
  private readonly queues = new Map<string, DeviceJob[]>();
  private readonly wakers = new Map<string, () => void>();
  private readonly answers = new Map<string, Answer>();

  /** Queues `command` for the device and resolves with its result. Rejects when no result comes within `ms`. */
  run(machine: string, command: string, ms: number): Promise<DeviceOutput> {
    const job: DeviceJob = { id: randomUUID(), command };
    const queue = this.queueOf(machine);
    return new Promise((resolve, reject) => {
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        this.answers.delete(job.id);
        settle();
      };
      const timer = setTimeout(() => {
        const at = queue.indexOf(job);
        if (at >= 0) queue.splice(at, 1);
        finish(() => reject(new Error(`the device did not answer within ${ms / 1000} seconds`)));
      }, ms);
      this.answers.set(job.id, { machine, settle: (out) => finish(() => resolve(out)) });
      queue.push(job);
      this.wakers.get(machine)?.();
    });
  }

  /** The device's next command, or null when none came within `ms`. */
  poll(machine: string, ms: number): Promise<DeviceJob | null> {
    const queue = this.queueOf(machine);
    const next = () => queue.shift() ?? null;
    if (queue.length > 0) return Promise.resolve(next());
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wakers.delete(machine);
        resolve(null);
      }, ms);
      this.wakers.set(machine, () => {
        clearTimeout(timer);
        this.wakers.delete(machine);
        resolve(next());
      });
    });
  }

  /** Records a device's result. False when no command of that device waits for this id. */
  report(machine: string, result: DeviceResult): boolean {
    const answer = this.answers.get(result.id);
    if (!answer || answer.machine !== machine) return false;
    answer.settle({ exit: result.exit, stdout: result.stdout });
    return true;
  }

  private queueOf(machine: string): DeviceJob[] {
    let queue = this.queues.get(machine);
    if (!queue) {
      queue = [];
      this.queues.set(machine, queue);
    }
    return queue;
  }
}
