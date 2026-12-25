// Backups and restore (P6.3). Each User object writes a snapshot of its own tables to R2 once a day, and an operator can write one
// back. A snapshot is JSON, with BLOBs as base64, and the whole file is sealed under the vault key (the same AES-GCM as the vault),
// so nothing in a backup is readable without a vault key: not the email, not a sandbox name, not a provider key. The schedule lives
// in the object's KV storage and is not backed up.
import { z } from "zod";
import { userObject, type RouteContext } from "./access";
import { HttpError, jsonBody } from "./http";
import { keyringOf, loadSettings } from "./settings";
import { openWith, seal, type Keyring } from "./vault";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The user id, as the token format carries it. It becomes part of an R2 key, so anything else is refused. */
export const userId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "user id");

/** One stored value. A BLOB is `{ blob: <base64> }`, since JSON has no bytes. */
const cell = z.union([z.null(), z.number(), z.string(), z.object({ blob: z.base64() })]);
export type Cell = z.infer<typeof cell>;

/** A whole object's data. `format` lets a later layout be added without a restore reading the old one wrongly. */
export const snapshot = z.object({
  format: z.literal(1),
  user_id: userId,
  taken_at: z.iso.datetime(),
  tables: z.record(z.string(), z.array(z.record(z.string(), cell))),
});
export type Snapshot = z.infer<typeof snapshot>;

/** The body of `POST /operator/restore`. `confirm` repeats the user id, so a restore is never one stray field away. */
const restoreBody = z
  .object({ user_id: userId, date: z.iso.date(), confirm: z.string() })
  .refine((body) => body.confirm === body.user_id, { path: ["confirm"], message: "must be the user id" });

/** The body of `POST /operator/backup`. */
const backupBody = z.object({ user_id: userId });

/** Where one user's backups live: `backups/<user_id>/<YYYY-MM-DD>.sealed`. */
const BACKUP_EXT = ".sealed";
export const backupPrefix = (user: string) => `backups/${user}/`;
export const backupKey = (user: string, date: string) => `${backupPrefix(user)}${date}${BACKUP_EXT}`;

/** The UTC day a Date falls on, as YYYY-MM-DD. Backups are named by it. */
const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/** A SQL value as a snapshot cell. The Durable Object's SQL returns BLOBs as ArrayBuffer. */
export function cellOf(value: unknown): Cell {
  if (value instanceof ArrayBuffer) return { blob: Buffer.from(value).toString("base64") };
  if (value === null || typeof value === "number" || typeof value === "string") return value;
  throw new Error(`unsupported column value: ${typeof value}`);
}

/** A snapshot cell as a value to bind. */
export function valueOf(cell: Cell): string | number | null | Uint8Array {
  if (typeof cell === "object" && cell !== null) return new Uint8Array(Buffer.from(cell.blob, "base64"));
  return cell;
}

/** Every key under a prefix. R2 lists a page at a time, so this follows the cursor to the end. */
async function keysOf(bucket: R2Bucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    keys.push(...page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/**
 * Writes one day's backup, sealed under the active vault key, then deletes the user's backups older than the retention window. The
 * write comes first, so a failed write throws before any old backup is touched. Returns the day written.
 */
export async function writeBackup(bucket: R2Bucket, snap: Snapshot, keyring: Keyring, retentionDays: number, now: Date): Promise<string> {
  const date = dayOf(now);
  await bucket.put(backupKey(snap.user_id, date), new Uint8Array(seal(keyring.active.key, JSON.stringify(snap))));

  const oldest = dayOf(new Date(now.getTime() - retentionDays * DAY_MS));
  const prefix = backupPrefix(snap.user_id);
  const expired = (await keysOf(bucket, prefix)).filter((key) => key.slice(prefix.length, -BACKUP_EXT.length) < oldest);
  if (expired.length > 0) await bucket.delete(expired);
  return date;
}

/**
 * The snapshot in a stored backup. Null when it does not open under any vault key, or when what it holds is not a snapshot. A backup
 * opens under any key in VAULT_KEYS, so it needs no key id beside it: a key that is still in the keyring opens every backup sealed under it.
 */
export function openBackup(keyring: Keyring, bytes: Uint8Array): Snapshot | null {
  const plain = openWith(keyring, bytes, null);
  if (plain === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(plain);
  } catch {
    return null;
  }
  const parsed = snapshot.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** Deletes every backup of a user (account deletion, P1.3). Returns the keys that would not delete, so the response can list them. */
export async function deleteBackups(bucket: R2Bucket, user: string): Promise<string[]> {
  const keys = await keysOf(bucket, backupPrefix(user));
  const results = await Promise.allSettled(keys.map((key) => bucket.delete(key)));
  return keys.filter((_, index) => results[index].status === "rejected");
}

/** POST /operator/backup: takes the user's backup now, without waiting for the day's job. Operator key only. */
export async function backupUser(ctx: RouteContext): Promise<Response> {
  const body = await jsonBody(ctx.request, backupBody);
  const date = await userObject(ctx.env, body.user_id).backupNow(loadSettings(ctx.env).BACKUP_RETENTION_DAYS);
  if (date === null) throw new HttpError(404, "no account to back up");
  return Response.json({ backed_up: true, user_id: body.user_id, date });
}

/**
 * POST /operator/restore: writes a backup into its user's object, replacing the object's data. Refused (409) while a turn is running
 * or the account is being deleted. Restoring signs every device out, so the user signs in again.
 */
export async function restoreBackup(ctx: RouteContext): Promise<Response> {
  const body = await jsonBody(ctx.request, restoreBody);
  const stored = await ctx.env.BACKUPS.get(backupKey(body.user_id, body.date));
  if (!stored) throw new HttpError(404, "no backup for that user and date");

  const snap = openBackup(keyringOf(ctx.env), new Uint8Array(await stored.arrayBuffer()));
  if (snap === null || snap.user_id !== body.user_id) throw new HttpError(422, "backup does not open as a snapshot of that user");

  const refusal = await userObject(ctx.env, body.user_id).restore(snap);
  if (refusal !== null) throw new HttpError(409, refusal);
  return Response.json({ restored: true, user_id: body.user_id, date: body.date });
}
