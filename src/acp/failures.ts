// The one text of each failure cause (P21.5, design section 9). Every client shows these texts; only the way a client renders them differs.
// The detail fills the value a text names: a machine, a count, a commit, or the provider's own message.

import { Cause } from "../agent/failures.ts";
import { Protocol } from "../config.ts";
import { RpcFailure } from "./core/protocol.ts";

const TEXT: Record<Cause, (detail: string) => string> = {
  command_missing: () => `"agentbase" was not found on this computer. Put it on PATH, or give its full path as the command.`,
  server_down: () => "agentbase is not running. Start it: systemctl --user start agentbase",
  token_refused: () => "The agentbase token was refused. Run: agentbase init",
  unknown_machine: (machine) => `No machine named "${machine}". See: agentbase machines list`,
  machine_offline: (machine) => `Machine "${machine}" is offline. Start its daemon: agentbase daemon --token <token>`,
  provider_down: (message) => `${message}. The work is safe; send the message again.`,
  sandbox_gone: (machine) => `The sandbox for "${machine}" was removed. Start a new thread.`,
  agent_missing: (machine) => `The agent is not installed on "${machine}".`,
  login_missing: (machine) => `No Claude login is stored for "${machine}". Run: agentbase login claude`,
};

/** The text of one cause. */
export const textOf = (cause: Cause, detail = ""): string => TEXT[cause](detail);

/**
 * The JSON-RPC error that carries one cause to the client. Every cause is an internal error. None is sent as -32000, which ACP reserves for
 * authentication: a failure that is not an auth failure must not look like a sign-in problem to the client.
 */
export const failure = (cause: Cause, detail = ""): RpcFailure => new RpcFailure(Protocol.rpc.internal, textOf(cause, detail));
