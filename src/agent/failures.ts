// The failure causes. Each cause is named once, here. The server names a cause in an error reply, the ACP adapter and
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
  "agent_missing",
  "login_missing",
  "ade_missing",
  "ade_unpublished",
]);
export type Cause = z.infer<typeof Cause>;

/** The causes whose text names the agent (its binary, as the CLI commands are named): the finding carries it, so no text names one agent. */
export const AGENT_CAUSES: readonly Cause[] = [Cause.enum.agent_missing, Cause.enum.login_missing];

/** A cause the server found, with the value its text names (a machine, or the provider's own message), and the agent when its text names one. */
export const Finding = z
  .object({ cause: Cause, detail: z.string(), agent: z.string().min(1).optional() })
  .refine((f) => !AGENT_CAUSES.includes(f.cause) || f.agent !== undefined, { message: "this cause names its agent", path: ["agent"] });
export type Finding = z.infer<typeof Finding>;

/** A refused call's body (src/api/server.ts): the server's message and, when it names one, the cause and the agent its text names. */
export const CauseReply = z.object({ error: z.string().optional(), cause: Cause.optional(), agent: z.string().min(1).optional() });
export type CauseReply = z.infer<typeof CauseReply>;

/** The HTTP status each server-side cause is answered with. A refusal that is not one of these is a plain 500. */
export const STATUS: Partial<Record<Cause, number>> = { unknown_machine: 404, login_missing: 409, machine_offline: 409, agent_missing: 409, ade_missing: 409, ade_unpublished: 409, sandbox_gone: 410, provider_down: 503 };

/** An error the server answers with its cause, so a client can show the one text for it. */
export class CauseError extends Error {
  readonly cause: Cause;
  readonly status: number;
  /** The agent's binary, for a cause whose text names it (AGENT_CAUSES). */
  readonly agent: string | undefined;
  constructor(cause: Cause, message: string, agent?: string) {
    super(message);
    this.cause = cause;
    this.status = STATUS[cause] ?? 500;
    this.agent = agent;
  }
}
