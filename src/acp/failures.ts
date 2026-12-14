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
  claude_missing: (machine) => `claude is not installed on "${machine}".`,
  login_expired: (machine) => `The Claude login on "${machine}" expired. Run: agentbase login claude`,
  not_in_repo: (cwd) => `"${cwd}" is not inside a git repository. agentbase runs a project that is a git repository.`,
  no_origin: () => `This repository has no "origin" remote. Add one and push, then start the thread again.`,
  bad_origin: () => "The origin URL is not an https or ssh git URL agentbase can clone.",
  not_pushed: (sha) => `Your commit ${sha} is not pushed. Run: git push`,
  dirty: (count) => `You have uncommitted changes in ${count} file(s). Commit and push them, then start the thread again.`,
};

/** The causes about the project, which the client's thread can fix by committing or pushing. They are refusals; the rest are errors. */
const PROJECT = Cause.extract(["not_in_repo", "no_origin", "bad_origin", "not_pushed", "dirty"]);

/** The text of one cause. */
export const textOf = (cause: Cause, detail = ""): string => TEXT[cause](detail);

/** The JSON-RPC error that carries one cause to the client. */
export const failure = (cause: Cause, detail = ""): RpcFailure =>
  new RpcFailure(PROJECT.safeParse(cause).success ? Protocol.rpc.refused : Protocol.rpc.internal, textOf(cause, detail));
