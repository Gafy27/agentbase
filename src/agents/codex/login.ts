// Codex's login (`~/.codex/auth.json`): an OpenAI API key, or the ChatGPT tokens Codex keeps after a sign-in. The file is placed in the
// agent's config dir (CODEX_HOME) before a run; Codex may refresh the tokens there, and the refreshed file is read back.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const AUTH_FILE = "auth.json";

/** The shape of Codex's auth file: an API key, or the tokens of a sign-in. Either one is a login. */
export const AuthFile = z
  .object({
    OPENAI_API_KEY: z.string().min(1).nullish(),
    tokens: z.object({ access_token: z.string().min(1) }).passthrough().nullish(),
  })
  .passthrough()
  .refine((auth) => auth.OPENAI_API_KEY || auth.tokens, "the file holds neither an API key nor tokens");
export type AuthFile = z.infer<typeof AuthFile>;

export const parseAuth = (text: string): AuthFile => AuthFile.parse(JSON.parse(text));

/** The token a refresh keeps the same: the sign-in's access token, else the API key. */
export const tokenOf = (text: string): string => {
  const auth = parseAuth(text);
  return auth.tokens?.access_token ?? auth.OPENAI_API_KEY ?? "";
};

/** The login file for an OpenAI API key: the form Codex itself writes for `codex login --with-api-key`. */
export const fromApiKey = (key: string): string => JSON.stringify(AuthFile.parse({ OPENAI_API_KEY: key }));

/** The kind of a pasted OpenAI secret, or null. Anthropic's `sk-ant-` keys are not OpenAI's. */
export const kindOf = (secret: string) => (secret.startsWith("sk-") && !secret.startsWith("sk-ant-") ? "api-key" : null);

/** The login on this computer: Codex's own auth file. Throws, with the message the person sees, when there is none. */
export function localLogin(): string {
  const file = join(homedir(), ".codex", AUTH_FILE);
  if (existsSync(file)) return readFileSync(file, "utf8");
  throw new Error("no Codex login on this computer: run codex and sign in, then run login codex again");
}
