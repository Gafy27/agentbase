// The device routes (P16.1 D3). A daemon calls these two routes with its device's own token, and they act only on that device.
// Requests are zod-parsed. A poll is held open until a command is queued or the hold ends.

import type { IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { claimCommand, finishCommand, touchDevice, type DeviceRow } from "../storage/devices.ts";
import type { Db } from "../storage/store.ts";

const Result = z.strictObject({ id: z.uuid(), exit: z.number().int(), stdout: z.string() });

export interface DeviceCall { db: Db; device: DeviceRow; req: IncomingMessage; holdMs: number; pollMs: number }
export type DeviceRoute = (c: DeviceCall) => Promise<[status: number, body: unknown]>;

/** D3: the next command for this device, or 204 when none came within the hold. */
const poll: DeviceRoute = async ({ db, device, holdMs, pollMs }) => {
  await touchDevice(db, device.id);
  const until = Date.now() + holdMs;
  for (;;) {
    const job = await claimCommand(db, device.id);
    if (job) return [200, job];
    if (Date.now() >= until) return [204, undefined];
    await sleep(pollMs);
  }
};

/** D3: the result of a command this device is running. 404 when the driver has already dropped it. */
const report: DeviceRoute = async ({ db, device, req }) => {
  const result = Result.parse(await json(req));
  return (await finishCommand(db, device.id, result)) ? [204, undefined] : [404, { error: "no such command" }];
};

export const DEVICE_ROUTES: Record<string, DeviceRoute> = { "/device/poll": poll, "/device/result": report };
