// Devices (docs/devices.md): a computer that runs the daemon. The daemon polls for a command, and posts its result. Its calls carry the
// device's own token, not the config's.

import { z } from "zod";

export const DeviceJob = z.object({ id: z.uuid(), command: z.string() });
export type DeviceJob = z.infer<typeof DeviceJob>;

/** POST /device/result: the command's exit and output, for the job it names. */
export const DeviceResult = z.strictObject({ id: z.uuid(), exit: z.number().int(), stdout: z.string() });
export type DeviceResult = z.infer<typeof DeviceResult>;
