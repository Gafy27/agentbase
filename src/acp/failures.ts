// The one text of each failure cause. Every client shows these texts; only the way a client renders them differs.
// The detail fills the value a text names: a machine, a count, a commit, or the provider's own message. A cause about an agent also names
// the agent by its binary, which is also its CLI command (src/cli/main.ts), so no text is about one agent.

import { AGENT_CAUSES, Cause } from "../agent/failures.ts";
import { Protocol } from "../config.ts";
import { RpcFailure } from "./core/protocol.ts";

const TEXT: Record<Cause, (detail: string, agent: string) => string> = {
  command_missing: () => `"agentbase" was not found on this computer. Put it on PATH, or give its full path as the command.`,
  server_down: () => "agentbase is not running. Start it: systemctl --user start agentbase",
  token_refused: () => "The agentbase token was refused. Run: agentbase init",
  unknown_machine: (machine) => `No machine named "${machine}". See: agentbase machines list`,
  machine_offline: (machine) => `Machine "${machine}" is offline. Start its daemon: agentbase daemon --token <token>`,
  provider_down: (message) => `${message}. The work is safe; send the message again.`,
  sandbox_gone: (machine) => `The sandbox for "${machine}" was removed. Start a new thread.`,
  agent_missing: (machine, agent) => `${agent} is not installed on "${machine}".`,
  login_missing: (machine, agent) => `No ${agent} login is stored for "${machine}". Run: agentbase login ${agent}`,
  ade_missing: (detail) => `${detail} is not installed on this machine. Install it from the machine's ADE list.`,
  ade_unpublished: (detail) => `${detail} cannot be paired on this machine: its sandbox provider cannot publish a port.`,
};

/** The text of one cause. A cause that names its agent (AGENT_CAUSES) without one is a server bug, refused rather than shown half-filled. */
export const textOf = (cause: Cause, detail = "", agent?: string): string => {
  if (AGENT_CAUSES.includes(cause) && agent === undefined) throw new Error(`${cause} names its agent, and none was given`);
  return TEXT[cause](detail, agent ?? "");
};

/**
 * The JSON-RPC error that carries one cause to the client. Every cause is an internal error. None is sent as -32000, which ACP reserves for
 * authentication: a failure that is not an auth failure must not look like a sign-in problem to the client.
 */
export const failure = (cause: Cause, detail = "", agent?: string): RpcFailure => new RpcFailure(Protocol.rpc.internal, textOf(cause, detail, agent));
