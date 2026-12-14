// The failure causes (P21.5). Each cause is named once, here. The server names a cause in an error reply, the ACP adapter and
// `agentbase acp --check` turn it into one text (src/acp/failures.ts), and every client shows that same text. A cause is never a string
// typed at a call site: code reads `Cause.enum.name`.

import { z } from "zod";

export const Cause = z.enum([
  "command_missing",
  "server_down",
  "token_refused",
  "unknown_machine",
  "machine_offline",
  "provider_down",
  "sandbox_gone",
  "claude_missing",
  "login_expired",
  "not_in_repo",
  "no_origin",
  "bad_origin",
  "not_pushed",
  "dirty",
]);
export type Cause = z.infer<typeof Cause>;

/** A cause the server found, with the value its text names (a machine, or the provider's own message). */
export const Finding = z.object({ cause: Cause, detail: z.string() });
export type Finding = z.infer<typeof Finding>;

/** The HTTP status each server-side cause is answered with. A refusal that is not one of these is a plain 500. */
export const STATUS: Partial<Record<Cause, number>> = { unknown_machine: 404, login_expired: 409, machine_offline: 409, claude_missing: 409, sandbox_gone: 410, provider_down: 503 };

/** An error the server answers with its cause, so a client can show the one text for it. */
export class CauseError extends Error {
  readonly cause: Cause;
  readonly status: number;
  constructor(cause: Cause, message: string) {
    super(message);
    this.cause = cause;
    this.status = STATUS[cause] ?? 500;
  }
}
