// The T3 server's side of the relay: the paths the relay calls and serves, the pairing credential, and the token exchange. The shapes
// are T3 0.1.13's, as the InstaADE relay reads them (github.com/InsForge/instaADE, src-tauri/src/t3proxy). Every answer the relay
// reads from T3 is validated here before it is used.

import { z } from "zod";

/** The paths. T3 Code calls the relay's own copies of these; the relay calls T3's. */
export const Paths = {
  environment: "/.well-known/t3/environment",
  token: "/oauth/token",
  session: "/api/auth/session",
  ticket: "/api/auth/websocket-ticket",
  socket: "/ws",
  /** T3's shell: every thread and what it is doing. The relay reads it before it releases the sandbox. */
  shell: "/api/orchestration/shell",
} as const;

/** `subject_token_type` of a pairing credential. */
export const BOOTSTRAP_TOKEN_TYPE = "urn:t3:params:oauth:token-type:environment-bootstrap";
/** `subject_token_type` of an access token: exchanging it renews the session that issued it. */
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
/** The scope of a token the relay gives T3 Code when T3 asks for none. T3 0.1.16 requires a non-empty scope in the answer. */
export const DEFAULT_TOKEN_SCOPE = "environment";
export const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";

/** The RPC protocol the relay asks T3 for, whatever protocol the client asked the relay for. */
export const RPC_PROTOCOL = "2";
/** The header that names the RPC protocol on T3's REST routes, as the socket's query parameter does on its route. */
export const RPC_PROTOCOL_HEADER = "x-t3-orchestration-protocol";
/** The client's query parameters the relay does not forward: its ticket, its proof, and its own protocol choices. */
export const LOCAL_QUERY = ["wsTicket", "dpop", "orchestrationProtocol", "frameParts"] as const;

const PairingCredential = z.object({ credential: z.string().min(1) });

/**
 * The command that prints a pairing credential as JSON on the sandbox. `$base` is the T3 data directory the setup names (src/ades/core.ts).
 * The label and the lifetime come from config, so the credential is short-lived.
 */
export function pairingCommand(label: string, ttlMinutes: number): string {
  return `t3 auth pairing create --base-dir "$base" --json --ttl ${ttlMinutes}m --label '${label}'`;
}

/** The credential in the output of the pairing command: one JSON object, after any log lines. Anything else is refused. */
export function parsePairingOutput(stdout: string): string {
  const start = stdout.indexOf("{");
  let json: unknown = null;
  if (start !== -1) {
    try {
      json = JSON.parse(stdout.slice(start).trim());
    } catch {
      json = null;
    }
  }
  return PairingCredential.parse(json).credential;
}

/** The answer to a token exchange: a DPoP token, bound to the proof's key, and how long it lasts in seconds. */
export const TokenAnswer = z.object({
  access_token: z.string().min(1),
  token_type: z.literal("DPoP"),
  expires_in: z.number().nonnegative(),
});

/** The reason T3 gives for a refused exchange. The first of its fields that is set is the reason. */
export const Refusal = z.object({
  dpopFailureReason: z.string().optional(),
  code: z.string().optional(),
  error: z.string().optional(),
});

/** The form T3 Code sends to the relay's token route. */
export const TokenForm = z.object({
  grant_type: z.literal(TOKEN_EXCHANGE),
  subject_token: z.string().min(1),
});

/** A JSON object T3 answers with: the environment descriptor and the session. The relay serves them as they are. */
export const JsonObject = z.record(z.string(), z.unknown());

/**
 * The parts of T3's shell the relay reads to tell whether an agent works (classify.ts countWorking). Each field's type is what the
 * rules compare; anything else in a thread passes through unread.
 */
export const Shell = z.looseObject({
  threads: z.array(
    z.looseObject({
      status: z.string().nullish(),
      activeRunId: z.unknown().optional(),
      activityRunStatus: z.unknown().optional(),
      pendingBackgroundTasks: z.array(z.looseObject({ taskId: z.string().nullish(), awaited: z.unknown().optional() })).nullish(),
      pendingRuntimeRequest: z.looseObject({ blocking: z.unknown().optional(), kind: z.string().nullish(), userOnly: z.unknown().optional() }).nullish(),
      delegatedFrom: z.unknown().optional(),
      lineage: z.looseObject({ relationshipToParent: z.string().nullish() }).nullish(),
    }),
  ),
});

/**
 * The answer T3 Code gets for a request the relay does not send on while the sandbox sleeps: a failure with a reason, so T3 Code does
 * not wait for an answer that will not come.
 */
export const dieExit = (requestId: string | number, defect: string): string =>
  JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect }] } });

/** The answer to T3 Code's ping. The relay gives it while the sandbox sleeps: unanswered, T3 Code drops the socket and opens a new one. */
export const PONG = JSON.stringify({ _tag: "Pong" });
