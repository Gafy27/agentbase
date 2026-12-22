// Grok Build's login: the sign-in `grok login` writes to its home (GROK_HOME/auth.json), one entry per account session, each with its access
// token (`key`) and refresh token. Grok reads it from auth.json itself and may refresh it there, so the file placed in the sandbox is read
// back after a session (src/agents/login.ts). The form was read from a file `grok login` wrote (grok 2.0.21); a GROK_HOME holding only that
// file is signed in.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AUTH_FILE } from "./login-file.ts";

export * from "./login-file.ts";

/** Grok's home on this computer: GROK_HOME when it is set, as Grok itself reads it, else ~/.grok. */
const localHome = (): string => process.env.GROK_HOME || join(homedir(), ".grok");

/** The login on this computer: Grok's own auth file in its home. Throws, with the message the person sees, when there is none. */
export function localLogin(): string {
  const file = join(localHome(), AUTH_FILE);
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw new Error("no Grok login on this computer: run grok login, then run login grok again");
}
