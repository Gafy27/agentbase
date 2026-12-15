// `agentbase acp --check --machine <name>` (P21.5 step 5). It prints the machine's state and each failure that applies: the project in the
// current folder, then the server's findings for the machine (its login, its sandbox, the agent in it). It sends no ACP traffic. Exit 0 only
// when a session could start, so a script can use it.

import { z } from "zod";
import { Cause, CauseReply, Finding } from "../agent/failures.ts";
import { api, ApiError } from "../cli/api.ts";
import { Protocol } from "../config.ts";
import { resolveProject } from "./core/project.ts";
import { textOf } from "./failures.ts";

const CheckReply = z.object({
  machine: z.looseObject({ name: z.string(), state: z.string(), kind: z.string() }),
  findings: z.array(Finding),
});

/** The text of a call that did not answer. A cause the server named is shown as its one text; a refused token and a server that is down have theirs. */
export const callText = (err: unknown, machine: string): string => {
  if (err instanceof ApiError) {
    if (err.status === Protocol.unauthorized) return textOf(Cause.enum.token_refused);
    const named = CauseReply.safeParse(err.body);
    if (named.success && named.data.cause) {
      return textOf(named.data.cause, named.data.cause === Cause.enum.provider_down ? (named.data.error ?? "") : machine, named.data.agent);
    }
    return err.message;
  }
  // A call that never reached the server. Errors about the config (no file, no token) are not a server failure and keep their own message.
  if (err instanceof TypeError) return textOf(Cause.enum.server_down);
  throw err;
};

/** Prints the check and returns the exit code: 0 when a session could start, 1 otherwise. */
export async function check(machine: string, cwd: string, print: (line: string) => void = console.log): Promise<number> {
  const problems: string[] = [];
  // The project never refuses a folder: what the session gets from it is printed, not counted as a failure.
  for (const notice of (await resolveProject(cwd)).notices) print(notice);

  let reply: z.infer<typeof CheckReply> | undefined;
  try {
    reply = await api("POST", `/machines/${encodeURIComponent(machine)}/check`, CheckReply);
  } catch (err) {
    problems.push(callText(err, machine));
  }
  if (reply) {
    print(`machine ${reply.machine.name}: ${reply.machine.state} (${reply.machine.kind})`);
    for (const finding of reply.findings) problems.push(textOf(finding.cause, finding.detail, finding.agent));
  }

  for (const problem of problems) print(problem);
  if (problems.length > 0) return 1;
  print(`ok: a session on ${machine} can start from this folder`);
  return 0;
}
