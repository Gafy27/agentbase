// Sign-in for the tests. signInOwner runs the real flow the CLI and desktop app run: the owner's form, the one-time code and the token
// exchange. signInUser writes a user straight into that user's Durable Object, for the tests that need several users at once, since the
// Worker itself signs in only the owner. Both return the same shape, the pair a sign-in answers with, plus the user id.
import { createHash } from "node:crypto";
import { SELF, env } from "cloudflare:test";
import { expect } from "vitest";
import type { TokenPair } from "../src/tokens";

export const ORIGIN = "http://localhost:8787";
export const OWNER_ID = "owner";
/** Matches OWNER_USERNAME and OWNER_PASSWORD in vitest.config.mts. */
export const OWNER_LOGIN = "owner-test";
export const OWNER_PASSWORD = "correct horse battery staple";
export const REDIRECT = "http://127.0.0.1:53123/callback";
export const VERIFIER = "v".repeat(43);

export type SignedIn = TokenPair & { user_id: string };

const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

/** Each request gets its own client address, so the per-IP auth limit of one test never spends another test's budget. */
export const fresh = (): Record<string, string> => ({ "cf-connecting-ip": `10.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}` });

/** The owner signs in the way the CLI does: the form, the code it is redirected with, then the token exchange. */
export async function signInOwner(verifier = VERIFIER): Promise<SignedIn> {
  const form = new URLSearchParams({
    username: OWNER_LOGIN,
    password: OWNER_PASSWORD,
    redirect_uri: REDIRECT,
    code_challenge: challengeOf(verifier),
    code_challenge_method: "S256",
    state: "state-1",
  });
  const sent = await SELF.fetch(`${ORIGIN}/auth/cli`, { method: "POST", body: form, redirect: "manual", headers: fresh() });
  expect(sent.status).toBe(302);
  const location = new URL(sent.headers.get("location") ?? "");
  expect(location.origin + location.pathname).toBe(REDIRECT);
  expect(location.searchParams.get("state")).toBe("state-1");
  const res = await SELF.fetch(`${ORIGIN}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", ...fresh() },
    body: JSON.stringify({ code: location.searchParams.get("code"), code_verifier: verifier, redirect_uri: REDIRECT }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as SignedIn;
}

/** A user's pair, written into that user's own object. Used for the tests that need more than the owner. */
export async function signInUser(user: string): Promise<SignedIn> {
  const stub = env.USER.get(env.USER.idFromName(user));
  const pair = await stub.signInWithTokens({ id: user, login: `${user.toLowerCase()}@example.test` });
  return { user_id: user, ...pair };
}
