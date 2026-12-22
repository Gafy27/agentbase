// The one account this deployment has. Its login is two Worker secrets, OWNER_USERNAME and OWNER_PASSWORD, so neither is kept in
// storage. The account's User object is always named OWNER_ID. That name never changes, so renaming the login does not orphan the
// data behind it.
import { createHash, timingSafeEqual } from "node:crypto";
import type { Settings } from "./settings";

export const OWNER_ID = "owner";

/**
 * The account a sign-in leaves behind. The User object takes any id, since it is generic; the Worker only ever signs in OWNER_ID. login
 * is the login name, kept in the account row.
 */
export interface Account {
  id: string;
  login: string;
}

export function ownerAccount(settings: Settings): Account {
  return { id: OWNER_ID, login: settings.OWNER_USERNAME };
}

function digest(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

/**
 * True when both the login and the password match. Each is compared as a SHA-256 digest in constant time, and both are compared even
 * when the first fails, so a wrong login takes as long as a wrong password and neither length is revealed.
 */
export function checkLogin(settings: Settings, login: string, password: string): boolean {
  const loginMatches = timingSafeEqual(digest(login), digest(settings.OWNER_USERNAME));
  const passwordMatches = timingSafeEqual(digest(password), digest(settings.OWNER_PASSWORD));
  return loginMatches && passwordMatches;
}
