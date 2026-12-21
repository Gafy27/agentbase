// Grok's login file: the shape of its auth file, the token and kind of a pasted secret. Host-free, so the Worker can import it
// (src/agents/login-shapes.ts). The login on this computer, which reads GROK_HOME, is in login.ts.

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
