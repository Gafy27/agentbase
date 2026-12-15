// Encryption for stored secrets (agent logins, provider keys, connector tokens). They are kept in the SQLite database, sealed with
// AES-256-GCM. The key is sealKey in config.json: 32 random bytes, base64, written by init. Lose the key and the stored secrets
// cannot be opened; each must be added again.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

const IV_BYTES = 12;
const TAG_BYTES = 16;

export const VaultKey = z.base64()
  .transform((s) => Buffer.from(s, "base64"))
  .refine((key) => key.length === 32, "sealKey must be 32 random bytes, base64-encoded");

/** Stored layout: iv, then the GCM tag, then the ciphertext. */
export function seal(key: Buffer, plain: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Throws when the key is wrong or the stored bytes were changed (GCM checks both). */
export function open(key: Buffer, sealed: Buffer): string {
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV_BYTES));
  decipher.setAuthTag(sealed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(sealed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
}
