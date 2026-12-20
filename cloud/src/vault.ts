// AES-256-GCM on node:crypto (nodejs_compat). Same stored layout as src/credentials/vault.ts: iv, then the GCM tag, then the
// ciphertext. Synchronous, so seal and open stay synchronous everywhere they are used.
//
// The blob never holds a key id. The row that stores it does (key_id, or sealed_key_id and renewal_key_id). NULL means the
// local install's key, so a value sealed by the Node vault opens here unchanged: openColumn then tries every key in the keyring,
// and GCM's tag says which one is right.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A 32-byte AES key, base64. Parsed once, at settings load. */
export const VaultKey = z
  .base64()
  .transform((s) => Buffer.from(s, "base64"))
  .refine((key) => key.length === 32, "sealKey must be 32 random bytes, base64-encoded");

export interface KeyEntry {
  id: string;
  key: Buffer;
}

/** `active` seals new values. Every key in `all` can open old ones. */
export interface Keyring {
  active: KeyEntry;
  all: KeyEntry[];
}

/** A sealed value and the id of the key that sealed it. Store both: the key id beside the blob, never inside it. */
export interface SealedColumn {
  sealed: Buffer;
  key_id: string;
}

export function seal(key: Buffer, plain: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Throws when the key is wrong or the stored bytes were changed (GCM checks both). */
export function open(key: Buffer, sealed: Uint8Array): string {
  const bytes = Buffer.from(sealed);
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES));
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
}

/** Seals under the active key and returns the key id to store beside the blob. */
export function sealColumn(keyring: Keyring, plain: string): SealedColumn {
  return { sealed: seal(keyring.active.key, plain), key_id: keyring.active.id };
}

/** Opens a stored value. A key id names one key; null (a local install's value) tries every key. Returns null when none opens it. */
export function openWith(keyring: Keyring, sealed: Uint8Array, keyId: string | null): string | null {
  const candidates = keyId === null ? keyring.all : keyring.all.filter((entry) => entry.id === keyId);
  for (const { key } of candidates) {
    try {
      return open(key, sealed);
    } catch {
      // Not this key. Try the next one.
    }
  }
  return null;
}

/** Opens a stored column or throws. Used where the caller has no fallback. */
export function openColumn(keyring: Keyring, sealed: Uint8Array, keyId: string | null): string {
  const plain = openWith(keyring, sealed, keyId);
  if (plain === null) throw new Error("sealed value does not open under the keyring");
  return plain;
}
