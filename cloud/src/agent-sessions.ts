// The headless session routes under the local server's contract (src/api/routes.ts): POST /agent-sessions names its machine in the body, and
// the session's model, cancel and end sit under /agent-sessions/:id. The turns and the event stream are in turns.ts; the approval answer is in
// approvals.ts. A session starts from a repo URL (its working directory is a worktree of the repo, set up at each turn). A session that starts
// from a bundle of a local commit is not in the cloud yet, so it is refused rather than started without its project.
import { z } from "zod";
import { HttpError, jsonBody } from "./http";
import { principalOf, userObject, type RouteContext, type UserStub } from "./access";
import { CLOUD_PROVIDERS } from "./drivers";
import { agentNamed, DEFAULT_AGENT, headlessAgent, type Agent } from "./agents";
import { requireKey } from "./machines";
import { openSession } from "./turns";
import { readBackLogin } from "./interactive";
import { CONNECTION_NAME } from "./providers";
import { log } from "./log";
import type { Env } from "./env";
import { PermissionMode } from "../../src/agent/approvals.ts";
import { RepoUrl } from "../../src/session/workspace.ts";

/** POST /agent-sessions, as the local server takes it. Unknown fields are ignored there, and here. */
export const AgentSessionCreate = z.looseObject({
  machine: CONNECTION_NAME,
  agent: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  repo: RepoUrl.optional(),
  policy: PermissionMode.default(PermissionMode.enum.ask),
  bundle: z.string().optional(),
  base_sha: z.string().optional(),
  patch: z.string().optional(),
});

/** POST /agent-sessions/:id/model. */
export const AgentModelBody = z.strictObject({ model: z.string().min(1) });

/** The model ids an agent runs, as the local server lists them (`models`). */
const modelsOf = (agent: Agent): readonly { id: string; name: string }[] => agent.models;

/** The session the route names, for this user. Another user's session is not in this object, so it is not found. */
async function sessionOf(ctx: RouteContext) {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  const session = await user.sessionRow(userId, ctx.params.id);
  if (!session) throw new HttpError(404, "not found");
  return { user, userId, session };
}

/** The kill of a turn's process: its process group, else the process. `pid` is a number the Worker stored. */
const killCommand = (pid: string): string => `kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null; true`;

/**
 * Stops the session's running turn: it is recorded as cancelled, with its turn_end event, and its process is killed in the sandbox. Best
 * effort on the kill, as the local server's cancel is: a process the provider cannot reach keeps running, but its output is no longer stored.
 */
export async function cancelRunning(env: Env, user: UserStub, userId: string, session: string): Promise<void> {
  const running = await user.runningTurn(userId, session);
  if (running === null) return;
  await user.cancelTurn(userId, running.id);
  if (running.sandbox === null || running.pid === null || !/^\d+$/.test(running.pid)) return;
  const machine = await user.machine(userId, running.machine_id);
  if (machine === null) return;
  try {
    const apiKey = await requireKey(env, user, userId, machine);
    await CLOUD_PROVIDERS[machine.provider].run(apiKey, running.sandbox, killCommand(running.pid), machine.timeout_minutes);
  } catch (err) {
    log("error", "turn cancel could not stop the process", { error: err instanceof Error ? err.name : "unknown" });
  }
}

/** POST /agent-sessions: starts a headless session on the machine the body names. 201 with the session's id, machine and model. */
export async function createAgentSession(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const body = await jsonBody(ctx.request, AgentSessionCreate);
  if (body.bundle !== undefined || body.base_sha !== undefined || body.patch !== undefined) {
    throw new HttpError(409, "a session that starts from a bundle is not in the cloud yet");
  }
  const user = userObject(ctx.env, userId);
  const machine = await user.machineNamed(userId, body.machine);
  if (!machine) throw new HttpError(404, "not found");
  const name = body.agent ?? DEFAULT_AGENT;
  const agent = headlessAgent(name);
  if (agent === null) throw new HttpError(409, `${name} has no headless runs yet, so it cannot run a turn: start it as an interactive session`);
  const model = body.model ?? modelsOf(agent)[0]!.id;
  if (!modelsOf(agent).some((m) => m.id === model)) throw new HttpError(409, `${model} is not a model ${agent.label} runs`);
  const session = await openSession(ctx.env, user, userId, machine, { agent: agent.name, model, policy: body.policy, repo: body.repo ?? null });
  return Response.json(
    { id: session.id, machine: { name: machine.name, kind: "sandbox", state: "running" }, model, models: modelsOf(agent) },
    { status: 201 },
  );
}

/** GET /agent-sessions/:id: the model the session's next turn runs, and every model its agent runs. An ended session is a 409. */
export async function readAgentSession(ctx: RouteContext): Promise<Response> {
  const { session } = await sessionOf(ctx);
  if (session.ended_at !== null) throw new HttpError(409, "this session has ended: start a new one");
  const agent = agentNamed(session.agent)!;
  return Response.json({ id: session.id, model: session.model ?? modelsOf(agent)[0]!.id, models: modelsOf(agent) });
}

/** POST /agent-sessions/:id/model: the model the next turn runs. An id the agent does not run is a 422, and nothing changes. */
export async function setAgentSessionModel(ctx: RouteContext): Promise<Response> {
  const { user, userId, session } = await sessionOf(ctx);
  const body = await jsonBody(ctx.request, AgentModelBody);
  if (session.ended_at !== null) throw new HttpError(409, "this session has ended: start a new one");
  const agent = agentNamed(session.agent)!;
  if (!modelsOf(agent).some((m) => m.id === body.model)) throw new HttpError(422, `${body.model} is not a model ${agent.label} runs`);
  await user.setSessionModel(userId, session.id, body.model);
  return new Response(null, { status: 204 });
}

/** POST /agent-sessions/:id/cancel: stops the running turn, if there is one. */
export async function cancelAgentSession(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const { user, userId, session } = await sessionOf(ctx);
  await cancelRunning(env, user, userId, session.id);
  return new Response(null, { status: 204 });
}

/**
 * POST /agent-sessions/:id/end: stops the running turn, reads the session's login back, and marks the session ended. An ended session takes
 * no turn. As the local server's end does.
 */
export async function endAgentSession(ctx: RouteContext): Promise<Response> {
  const { env } = ctx;
  const { user, userId, session } = await sessionOf(ctx);
  await cancelRunning(env, user, userId, session.id);
  const machine = await user.machine(userId, session.machine_id);
  if (machine !== null) await readBackLogin(env, user, userId, machine, session.id);
  await user.markSessionEnded(userId, session.id);
  return new Response(null, { status: 204 });
}
