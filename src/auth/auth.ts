// Built-in login (P1.4): signup, password checks, login throttling, the CLI handoff code and CLI tokens.
// No external identity provider (L3). Every input is parsed by a zod schema before it is used.

import * as crypto from "node:crypto";
import { z } from "zod";
import { Email, newSecret } from "../storage/entities.ts";
import { PG_UNIQUE_VIOLATION, audit, hashSecret, many, one, type Db } from "../storage/store.ts";

// Node has crypto.argon2 (24.7+), but @types/node 22 does not declare it yet, so it is typed here. Remove the cast when @types/node is 24+.
const { randomBytes, timingSafeEqual } = crypto;
const argon2 = (crypto as unknown as {
  argon2(alg: "argon2id", o: { message: string; nonce: Buffer; memory: number; passes: number; parallelism: number; tagLength: number },
    cb: (err: Error | null, key: Buffer) => void): void;
}).argon2;

/** A login or signup that did not succeed. Its message reaches the browser, so it never says whether an account exists (D7). */
export class AuthError extends Error {}

// --- Inputs ---

// D3: 1 to 128 characters, any characters, no composition rules. The 15-character minimum was removed by the owner.
const Password = z.string()
  .min(1, { error: "enter a password" })
  .max(128, { error: "the password must be at most 128 characters" });

const Credentials = z.object({ email: Email, password: Password });

// D5: the CLI's callback on this machine only, so a code is never sent to another host.
export const Handoff = z.object({
  redirect: z.url({ protocol: /^http$/, hostname: /^(127\.0\.0\.1|localhost|\[::1\])$/ }),
  state: z.string().min(1).max(256),
});

// --- Passwords (D3): Argon2id at the OWASP minimum. The parameters live in the stored string, so they can be raised later. ---

const ARGON2 = { memory: 19456, passes: 2, parallelism: 1 };
const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/;
const Stored = z.string().regex(PHC).transform((s) => {
  const [, m, t, p, salt, hash] = s.match(PHC)!;
  return { memory: Number(m), passes: Number(t), parallelism: Number(p), salt: Buffer.from(salt!, "base64"), hash: Buffer.from(hash!, "base64") };
});

const derive = (password: string, o: { salt: Buffer; memory: number; passes: number; parallelism: number; tagLength: number }) =>
  new Promise<Buffer>((resolve, reject) => argon2("argon2id",
    { message: password, nonce: o.salt, memory: o.memory, passes: o.passes, parallelism: o.parallelism, tagLength: o.tagLength },
    (err, key) => (err ? reject(err) : resolve(key))));

const b64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, { salt, ...ARGON2, tagLength: 32 });
  return `$argon2id$v=19$m=${ARGON2.memory},t=${ARGON2.passes},p=${ARGON2.parallelism}$${b64(salt)}$${b64(hash)}`;
}

async function verifyPassword(stored: string, password: string): Promise<boolean> {
  const s = Stored.parse(stored);
  const candidate = await derive(password, { ...s, tagLength: s.hash.length });
  return timingSafeEqual(candidate, s.hash);
}

// --- Throttling (D7): ten failures lock an account or an address for 15 minutes. One table, one rule. ---

const THROTTLE = { maxFailures: 10, lockSeconds: 15 * 60 };
const throttleKeys = (email: string, ip: string) => [`email:${email}`, `ip:${ip}`];

async function isLocked(db: Db, keys: string[]): Promise<boolean> {
  const row = await one(db, z.object({ locked: z.boolean() }),
    "SELECT EXISTS (SELECT 1 FROM login_throttle WHERE key = ANY($1::text[]) AND locked_until > now()) AS locked", [keys]);
  return row.locked;
}

async function recordFailure(db: Db, keys: string[]): Promise<void> {
  // The counter starts again when a lock is set, so a lock lasts one window and then the key gets a fresh count.
  await db.query(
    `INSERT INTO login_throttle (key, failures) SELECT k, 1 FROM unnest($1::text[]) AS k
     ON CONFLICT (key) DO UPDATE SET
       failures = CASE WHEN login_throttle.failures + 1 >= $2::int THEN 0 ELSE login_throttle.failures + 1 END,
       locked_until = CASE WHEN login_throttle.failures + 1 >= $2::int THEN now() + make_interval(secs => $3::float8)
                           ELSE login_throttle.locked_until END`,
    [keys, THROTTLE.maxFailures, THROTTLE.lockSeconds]);
}

// --- Signup and login ---

const Made = z.object({ id: z.uuid(), org: z.uuid() });

/** D2, P9.1 D1: a new person with a personal org they own, named after the email. One statement, so there is never a person without a membership. */
async function personalOrg(db: Db, email: string, passwordHash: string | null, id: string): Promise<string> {
  const made = await one(db, Made,
    `WITH o AS (INSERT INTO orgs (name) VALUES ($1::text) RETURNING id),
     u AS (INSERT INTO users (id, email, password_hash) VALUES ($3::uuid, $1::text, $2::text) RETURNING id),
     m AS (INSERT INTO memberships (org_id, user_id, role) SELECT o.id, u.id, 'owner' FROM o, u RETURNING user_id, org_id)
     SELECT user_id AS id, org_id AS org FROM m`, [email, passwordHash, id]);
  return made.id;
}

/**
 * D2, P9.1 D1, D6: creates the person with either their membership of the org that added them (by email or by invite code) and
 * no org of their own, or, when nobody added them, a personal org they own named after the email. Each is one statement, so
 * there is never a person without a membership.
 */
export async function signup(db: Db, form: unknown): Promise<string> {
  const { email, password, invite } = Credentials.extend({ invite: z.string().trim().optional() }).parse(form);
  const hash = await hashPassword(password);
  const id = crypto.randomUUID();
  try {
    const added = await many(db, Made,
      `WITH claim AS (UPDATE invites SET redeemed_at = now(), redeemed_by = $2::uuid
         WHERE redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now() AND (code_hash = $1 OR email = $3::text)
         RETURNING org_id, role, created_by),
       u AS (INSERT INTO users (id, email, password_hash) SELECT $2::uuid, $3::text, $4::text WHERE EXISTS (SELECT 1 FROM claim) RETURNING id),
       m AS (INSERT INTO memberships (org_id, user_id, role, invited_by) SELECT c.org_id, u.id, c.role, c.created_by FROM claim c, u
         RETURNING user_id, org_id)
       SELECT user_id AS id, org_id AS org FROM m`, [invite ? hashSecret(invite) : null, id, email, hash]);
    for (const m of added) await audit(db, m.org, m.id, "invite.redeem", m.id);
    if (added[0]) return added[0].id;
    if (invite) throw new AuthError("the invite is invalid, used or expired");
    return await personalOrg(db, email, hash, id);
  } catch (err) {
    if (err instanceof AuthError) throw err;
    if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new AuthError("could not create the account");
    throw err;
  }
}

/**
 * Google sign-in (P1.5): the account with this email, which Google has verified, or a new one with a personal org, as signup
 * makes it. A Google account has no password.
 */
export async function googleAccount(db: Db, email: string): Promise<string> {
  const [user] = await many(db, z.object({ id: z.uuid() }), "SELECT id FROM users WHERE email = $1", [email]);
  if (user) return user.id;
  try {
    return await personalOrg(db, email, null, crypto.randomUUID());
  } catch (err) {
    if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new AuthError("could not create the account");
    throw err;
  }
}

/** Returns the user id when the password is right and neither key is locked. Every other outcome gives the same error (D7). */
export async function login(db: Db, form: unknown, ip: string): Promise<string> {
  const { email, password } = Credentials.parse(form);
  const keys = throttleKeys(email, ip);
  const [user] = await many(db, z.object({ id: z.uuid(), password_hash: z.string().nullable() }),
    "SELECT id, password_hash FROM users WHERE email = $1", [email]);
  if (!user?.password_hash) await hashPassword(password); // an unknown email, or a Google account, spends the same time as a known one
  if (!user?.password_hash || !(await verifyPassword(user.password_hash, password)) || (await isLocked(db, keys))) {
    await recordFailure(db, keys);
    throw new AuthError("Login failed; Invalid user ID or password.");
  }
  await db.query("DELETE FROM login_throttle WHERE key = $1", [keys[0]]);
  return user.id;
}

// --- Tokens (D4): a random secret, stored only as its hash, with an expiry and a revoked time ---

// Q21 (proposed): a login code lasts a minute; a CLI token lasts 90 days or until logout.
const LIFETIME_SECONDS = { code: 60, cli: 90 * 24 * 60 * 60 };

/** A token works in one org (P9.1 Q53): the org is set when it is issued, and org switch changes it. */
async function issue(db: Db, userId: string, kind: "code" | "cli", orgId: string): Promise<string> {
  const secret = newSecret();
  await db.query(
    "INSERT INTO tokens (user_id, kind, token_hash, expires_at, org_id) VALUES ($1, $2, $3, now() + make_interval(secs => $4::float8), $5)",
    [userId, kind, hashSecret(secret), LIFETIME_SECONDS[kind], orgId]);
  return secret;
}

/** D5: the one-time code the browser carries back to the CLI's localhost callback. It works in the person's oldest active org. */
export async function issueCode(db: Db, userId: string): Promise<string> {
  const [home] = await many(db, z.object({ org_id: z.uuid() }),
    "SELECT org_id FROM memberships WHERE user_id = $1 AND status = 'active' ORDER BY joined_at LIMIT 1", [userId]);
  if (!home) throw new AuthError("this account is not in any org: ask an owner for an invite");
  return issue(db, userId, "code", home.org_id);
}

/** D5: a code works once, and only until it expires. Exchanging it gives a CLI token for the code's org. */
export async function exchangeCode(db: Db, code: string): Promise<string> {
  const [row] = await many(db, z.object({ user_id: z.uuid(), org_id: z.uuid() }),
    `UPDATE tokens SET revoked_at = now()
     WHERE token_hash = $1 AND kind = 'code' AND revoked_at IS NULL AND expires_at > now() RETURNING user_id, org_id`,
    [hashSecret(code)]);
  if (!row) throw new AuthError("the login code is invalid or has expired");
  return issue(db, row.user_id, "cli", row.org_id);
}

/** D4: logout revokes the CLI token it is given. Any other value does nothing. */
export async function logout(db: Db, token: string): Promise<void> {
  await db.query("UPDATE tokens SET revoked_at = now() WHERE token_hash = $1 AND kind = 'cli' AND revoked_at IS NULL", [hashSecret(token)]);
}
