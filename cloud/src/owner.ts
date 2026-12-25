// The one owner of this deployment. The Worker has a single login: the owner's password, checked against a hash held in the
// OWNER_PASSWORD_HASH secret. The user id is fixed, so every sign-in (web, CLI, desktop) reaches the same user object.
import { z } from "zod";

/** The one user id of this deployment. Tokens and the user object are named by it. */
export const OWNER_ID = "owner";

/** A user id as the token format carries it: letters, digits and underscores, so a dot can split a token. */
export const userIdText = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_]+$/, "user ids hold letters, digits and underscores only");

/** The password as typed. Long enough to bound the work a guess costs, short enough to be a sane input. */
export const password = z.string().min(1).max(1024);

/** PBKDF2-SHA256 rounds. 100,000 is the most the Workers WebCrypto API allows. */
export const ROUNDS = 100_000;

/** The stored form: pbkdf2-sha256$<rounds>$<salt, base64url>$<hash, base64url>. scripts/owner-password.mjs writes it. */
export const passwordHash = z
  .string()
  .regex(/^pbkdf2-sha256\$[0-9]{4,7}\$[A-Za-z0-9_-]{16,}\$[A-Za-z0-9_-]{43}$/, "a PBKDF2-SHA256 password hash");

function fromBase64url(text: string): Uint8Array {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  const binary = atob(base64);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function derive(candidate: string, salt: Uint8Array, rounds: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(candidate), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: rounds, hash: "SHA-256" }, key, 256);
  return new Uint8Array(bits);
}

/** Compares two byte strings in time that depends only on their length. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * True when the candidate password is the owner's. False when there is no stored hash, when the stored hash is malformed, or
 * when the candidate is not a valid password. A false answer never says which of those it was.
 */
export async function passwordMatches(candidate: string, stored: string | undefined): Promise<boolean> {
  const parsedPassword = password.safeParse(candidate);
  const parsedHash = passwordHash.safeParse(stored);
  if (!parsedPassword.success || !parsedHash.success) return false;
  const [, rounds, saltText, hashText] = parsedHash.data.split("$");
  const expected = fromBase64url(hashText);
  const actual = await derive(parsedPassword.data, fromBase64url(saltText), Number(rounds));
  return sameBytes(actual, expected);
}
