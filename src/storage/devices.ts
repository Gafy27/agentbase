// The device rows and their command queue (P16.1 D2, D4). Rows are parsed by the zod schemas here; the store's `many` and `one` run the SQL.

import { z } from "zod";
import { hashSecret, many, one, type Db } from "./store.ts";

export const DeviceRow = z.object({ id: z.uuid(), org_id: z.uuid(), name: z.string() });
export type DeviceRow = z.infer<typeof DeviceRow>;
const Id = z.object({ id: z.uuid() });
const Job = z.object({ id: z.uuid(), command: z.string() });
/** A command's state as the driver reads it. A row the driver has dropped reads as no row at all. */
export const Reply = z.object({ state: z.enum(["queued", "running", "done"]), exit: z.number().int().nullable(), stdout: z.string().nullable() });
export type Reply = z.infer<typeof Reply>;

/** Stores the device with its token's hash. The caller shows the token once and never keeps it. */
export async function addDevice(db: Db, org: string, name: string, token: string): Promise<string> {
  return (await one(db, Id, "INSERT INTO devices (org_id, name, token_hash) VALUES ($1, $2, $3) RETURNING id", [org, name, hashSecret(token)])).id;
}

/** The device a daemon's token belongs to, or null. */
export async function deviceByToken(db: Db, token: string): Promise<DeviceRow | null> {
  const [row] = await many(db, DeviceRow, "SELECT id, org_id, name FROM devices WHERE token_hash = $1", [hashSecret(token)]);
  return row ?? null;
}

export const touchDevice = (db: Db, id: string) => db.query("UPDATE devices SET last_seen_at = now() WHERE id = $1", [id]);

export async function deviceName(db: Db, id: string): Promise<string | null> {
  const [row] = await many(db, z.object({ name: z.string() }), "SELECT name FROM devices WHERE id = $1", [id]);
  return row?.name ?? null;
}

export async function enqueue(db: Db, device: string, command: string): Promise<string> {
  return (await one(db, Id, "INSERT INTO device_commands (device_id, command) VALUES ($1, $2) RETURNING id", [device, command])).id;
}

/** Claims the oldest queued command. Two polls never claim the same one. */
export async function claimCommand(db: Db, device: string): Promise<z.infer<typeof Job> | null> {
  const [job] = await many(db, Job,
    `UPDATE device_commands SET state = 'running' WHERE id = (
       SELECT id FROM device_commands WHERE device_id = $1 AND state = 'queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING id, command`, [device]);
  return job ?? null;
}

/** Records a result for a command this device is running. False when there is no such running command. */
export async function finishCommand(db: Db, device: string, result: { id: string; exit: number; stdout: string }): Promise<boolean> {
  const rows = await many(db, Id,
    "UPDATE device_commands SET state = 'done', exit = $3, stdout = $4 WHERE id = $1 AND device_id = $2 AND state = 'running' RETURNING id",
    [result.id, device, result.exit, result.stdout]);
  return rows.length === 1;
}

export async function commandReply(db: Db, id: string): Promise<Reply | null> {
  const [row] = await many(db, Reply, "SELECT state, exit, stdout FROM device_commands WHERE id = $1", [id]);
  return row ?? null;
}

export const dropCommand = (db: Db, id: string) => db.query("DELETE FROM device_commands WHERE id = $1", [id]);
