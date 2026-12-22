// Codex's login (`~/.codex/auth.json`): an OpenAI API key, or the ChatGPT tokens Codex keeps after a sign-in. The file is placed in the
// agent's config dir (CODEX_HOME) before a run; Codex may refresh the tokens there, and the refreshed file is read back.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AUTH_FILE } from "./login-file.ts";

export * from "./login-file.ts";

/** The login on this computer: Codex's own auth file. Throws, with the message the person sees, when there is none. */
export function localLogin(): string {
  const file = join(homedir(), ".codex", AUTH_FILE);
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw new Error("no Codex login on this computer: run codex and sign in, then run login codex again");
}
