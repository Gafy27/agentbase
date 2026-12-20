// WorkOS AuthKit over its HTTP API. The calls are plain fetch, so the Worker needs no SDK.
import { z } from "zod";
import { HttpError } from "./http";

const WORKOS_API = "https://api.workos.com";

/** WorkOS user ids look like user_01H..., letters, digits and underscores. A dot would clash with the token format. */
export const workosUserId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_]+$/, "WorkOS user ids hold letters, digits and underscores only");

/** The account WorkOS confirmed. The email is lowercased, so a confirmation compares the same way every time. */
export const account = z.object({
  id: workosUserId,
  email: z.email().max(320).transform((email) => email.toLowerCase()),
});
export type Account = z.infer<typeof account>;

const authenticated = z.object({ user: account });

/** The AuthKit authorize URL. A CLI passes its PKCE challenge; the web flow passes none. */
export function authorizeUrl(options: { clientId: string; redirectUri: string; state: string; codeChallenge?: string }): string {
  const url = new URL("/user_management/authorize", WORKOS_API);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("provider", "authkit");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("state", options.state);
  if (options.codeChallenge) {
    url.searchParams.set("code_challenge", options.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

/**
 * Exchanges an authorization code for the WorkOS user id. The web client is confidential and sends its API key.
 * The CLI and desktop are public clients: they send the PKCE verifier and no secret.
 * Any failure throws before the caller writes anything.
 */
export async function exchangeCode(
  input:
    | { kind: "confidential"; clientId: string; apiKey: string; code: string }
    | { kind: "public"; clientId: string; code: string; codeVerifier: string },
): Promise<Account> {
  const body =
    input.kind === "confidential"
      ? { client_id: input.clientId, client_secret: input.apiKey, grant_type: "authorization_code", code: input.code }
      : { client_id: input.clientId, grant_type: "authorization_code", code: input.code, code_verifier: input.codeVerifier };

  let response: Response;
  try {
    response = await fetch(new URL("/user_management/authenticate", WORKOS_API), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new HttpError(502, "sign-in provider unreachable");
  }

  if (response.status >= 500) throw new HttpError(502, "sign-in provider failed");
  if (!response.ok) throw new HttpError(400, "sign-in was refused: the code or verifier is not valid");

  const parsed = authenticated.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new HttpError(502, "sign-in provider returned an unexpected account");
  return parsed.data.user;
}
