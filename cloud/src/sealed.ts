// Small signed-and-encrypted values for cookies: the sign-in state and the web session. AES-GCM under the vault keys,
// so a cookie can be neither read nor changed by the browser. Expiry is checked on open.
import { z } from "zod";
import { openWith, seal, type Keyring } from "./vault";

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function fromBase64Url(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

/** A random URL-safe token, for OAuth state. */
export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function sealValue(keyring: Keyring, value: unknown): string {
  return toBase64Url(seal(keyring.active.key, JSON.stringify(value)));
}

/** Returns the parsed value, or null when the cookie is forged, was sealed under another key, or has expired. */
export function openValue<T extends z.ZodType>(keyring: Keyring, cookie: string | undefined, schema: T): z.infer<T> | null {
  if (!cookie) return null;
  const plain = openWith(keyring, fromBase64Url(cookie), null);
  if (plain === null) return null;
  const parsed = schema.safeParse(JSON.parse(plain));
  return parsed.success ? parsed.data : null;
}

/** Expiry for a sealed value, in epoch seconds. */
export function expiresIn(seconds: number): number {
  return Math.floor(Date.now() / 1000) + seconds;
}

export const unexpired = (exp: number): boolean => exp > Math.floor(Date.now() / 1000);
