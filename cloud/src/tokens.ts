// Tokens (SPEC §4, phase 1.2): the format, the scopes, the lifetimes and the hash. Storage lives in the User object (user.ts);
// the rules for who may call a route live in access.ts. Each token is <prefix><user_id>.<secret>. The secret is 32 random
// bytes in base64url, and the User object keeps only the SHA-256 of the whole token.
import { z } from "zod";
import { randomToken } from "./sealed";

/** A user id: letters, digits and underscores only, so the dot that splits a token is never inside one. */
export const USER_ID = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_]+$/, "user ids hold letters, digits and underscores only");

export const SCOPES = z.enum([
  "machines:read",
  "machines:write",
  "sessions:write",
  "providers:write",
  "connections:write",
  "admin",
]);
export type Scope = z.infer<typeof SCOPES>;

export const KINDS = z.enum(["session", "refresh", "api"]);
export type Kind = z.infer<typeof KINDS>;

/** The prefix each kind carries. A token names its kind, so the Worker applies the right rule before any lookup. */
const PREFIX: Record<Kind, string> = { session: "abs", refresh: "abr", api: "abk" };
const KIND_OF_PREFIX: Record<string, Kind> = Object.fromEntries(KINDS.options.map((kind) => [PREFIX[kind], kind]));

export const SESSION_SECONDS = 60 * 60;
export const REFRESH_SECONDS = 30 * 24 * 60 * 60;
export const API_MAX_DAYS = 365;

/** A token's text: a known prefix, the user id, a dot, then 43 base64url characters (32 bytes). */
const TOKEN = z.string().max(256).regex(/^(?:abs|abr|abk)_[A-Za-z0-9_]+\.[A-Za-z0-9_-]{43}$/, "a token");

export interface ParsedToken {
  kind: Kind;
  userId: string;
}

/** Reads the kind and the user id from a token's text. Null for anything that is not a token. The secret is not checked here. */
export function parseToken(raw: string): ParsedToken | null {
  if (!TOKEN.safeParse(raw).success) return null;
  const head = raw.slice(0, raw.indexOf("."));
  const userId = USER_ID.safeParse(head.slice(4));
  return userId.success ? { kind: KIND_OF_PREFIX[head.slice(0, 3)], userId: userId.data } : null;
}

export function mintToken(kind: Kind, userId: string): string {
  return `${PREFIX[kind]}_${userId}.${randomToken(32)}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** An ISO-8601 instant `seconds` after `now`. Stored as text, so it compares as text. */
export function expiresAfter(seconds: number, now: Date): string {
  return new Date(now.getTime() + seconds * 1000).toISOString();
}

export function isExpired(expiresAt: string | null, now: Date): boolean {
  return expiresAt !== null && expiresAt <= now.toISOString();
}

/** A token as the User object reads it back. The hash is never selected, so it never reaches this shape. */
export const storedToken = z.object({
  id: z.string(),
  user_id: z.string(),
  kind: KINDS,
  name: z.string(),
  scopes: z.preprocess((value) => (typeof value === "string" ? JSON.parse(value) : value), z.array(SCOPES)),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
  parent_id: z.string().nullable(),
});
export type StoredToken = z.infer<typeof storedToken>;

/** What GET /tokens returns: everything about a token but its user and its hash. */
export const tokenView = storedToken.omit({ user_id: true });
export type TokenView = z.infer<typeof tokenView>;

/** Who a valid token is. Scopes are the token's own; a session holds every scope. */
export type Principal = Pick<StoredToken, "id" | "user_id" | "kind" | "scopes">;

export const tokenPair = z.object({
  session: z.string(),
  refresh: z.string(),
  session_expires_at: z.string(),
});
export type TokenPair = z.infer<typeof tokenPair>;

/** The DDL for the tokens table. It lives in the User object only: the shared src/storage/schema.sql is unchanged. */
export const TOKENS_SCHEMA = `
-- Control-plane tokens (phase 1.2). Only the SHA-256 of a token is stored. parent_id links a session to the refresh token that
-- minted it, and a refresh token to the one it replaced: that chain is a family, and reuse of a spent token revokes all of it.
CREATE TABLE IF NOT EXISTS tokens (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users,
  kind         TEXT NOT NULL CHECK (kind IN (${KINDS.options.map((kind) => `'${kind}'`).join(", ")})),
  name         TEXT NOT NULL DEFAULT '',
  hash         TEXT NOT NULL UNIQUE,
  scopes       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  expires_at   TEXT,
  revoked_at   TEXT,
  parent_id    TEXT REFERENCES tokens
);
CREATE INDEX IF NOT EXISTS tokens_parent ON tokens (parent_id);
`;
