// Grok Build's login: the sign-in `grok login` writes to its home (GROK_HOME/auth.json), one entry per account session, each with its access
// token (`key`) and refresh token. Grok reads it from auth.json itself and may refresh it there, so the file placed in the sandbox is read
// back after a session (src/agents/login.ts). The form was read from a file `grok login` wrote (grok 2.0.21); a GROK_HOME holding only that
// file is signed in.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const AUTH_FILE = "auth.json";

/** One signed-in session: its access token and the refresh token that keeps it current. Grok's other fields are kept as they are. */
const SignInSession = z.looseObject({ key: z.string().min(1), refresh_token: z.string().min(1) });

/** The sessions by Grok's own name for each. At least one, or the file signs nothing in. */
export const AuthFile = z.record(z.string().min(1), SignInSession).refine((sessions) => Object.keys(sessions).length > 0, "the file holds no signed-in session");
export type AuthFile = z.infer<typeof AuthFile>;

export const parseAuth = (text: string): AuthFile => AuthFile.parse(JSON.parse(text));

/** The token a refresh changes: the sessions' access tokens. */
export const tokenOf = (text: string): string => Object.values(parseAuth(text)).map((s) => s.key).join("\n");

/** A pasted secret is never a Grok login: Grok signs in only through `grok login`. */
export const kindOf = (_secret: string) => null;

/** Grok's home on this computer: GROK_HOME when it is set, as Grok itself reads it, else ~/.grok. */
const localHome = (): string => process.env.GROK_HOME || join(homedir(), ".grok");

/** The login on this computer: Grok's own auth file in its home. Throws, with the message the person sees, when there is none. */
export function localLogin(): string {
  const file = join(localHome(), AUTH_FILE);
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw new Error("no Grok login on this computer: run grok login, then run login grok again");
}
