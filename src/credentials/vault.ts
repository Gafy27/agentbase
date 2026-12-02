// Encryption for stored subscription tokens. Owner decision: they are kept in Postgres, encrypted, not in a secret
// store (this amends P3.3 D1 and G2). AES-256-GCM. The key is AGENTBASE_SECRET_KEY: 32 random bytes, base64. The API and
// the worker must read the same key. Lose the key and the stored tokens cannot be opened; the owner must sign in again.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

const IV_BYTES = 12;
const TAG_BYTES = 16;

export const VaultKey = z.base64()
  .transform((s) => Buffer.from(s, "base64"))
  .refine((key) => key.length === 32, "AGENTBASE_SECRET_KEY must be 32 random bytes, base64-encoded");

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
