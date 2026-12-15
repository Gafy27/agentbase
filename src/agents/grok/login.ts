// Grok Build's login: an xAI API key (`xai-...`), kept in the agent's config file (GROK_HOME/auth.json) once placed. The file's name is
// the one the docs name for the enterprise auth file; its exact format is not documented, so parse accepts only the key shape this file
// writes. The sign-in (`grok login`) keeps its own tokens, which agentbase does not store.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const AUTH_FILE = "auth.json";

/** The shape of the login file agentbase places: the xAI API key. */
export const AuthFile = z.object({ XAI_API_KEY: z.string().min(1) }).passthrough();
export type AuthFile = z.infer<typeof AuthFile>;

export const parseAuth = (text: string): AuthFile => AuthFile.parse(JSON.parse(text));

/** The token a refresh keeps the same: the API key. An API key does not refresh, so this is the same value every time. */
export const tokenOf = (text: string): string => parseAuth(text).XAI_API_KEY;

/** The kind of a pasted xAI secret, or null. xAI keys start with `xai-`. */
export const kindOf = (secret: string) => (secret.startsWith("xai-") ? "api-key" : null);

/** The login on this computer: Grok's own auth file in its home. Throws, with the message the person sees, when there is none. */
export function localLogin(): string {
  const file = join(homedir(), ".grok", AUTH_FILE);
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw new Error("no Grok login on this computer: run grok and sign in, then run login grok again");
}
