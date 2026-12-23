// Interactive agent sessions: POST /agent-session starts one on a machine, and POST /agent-session/end reads its login back (the local
// server's startAgentSession and endAgentSession, src/session/interactive.ts). The session runs in a detached tmux session in the sandbox.
// A terminal attaches to it through the pty relay (terminal.ts), so the start answers attach: "pty" and there is no ssh path.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError, jsonBody } from "./http";
import { principalOf, userObject, type RouteContext, type UserStub } from "./access";
import { CLOUD_PROVIDERS } from "./drivers";
import { ensureRunning, providerCall, requireKey, type MachineRow } from "./machines";
import { gitBindingOf, gitScript, type GitBinding } from "./git";
import { DEFAULT_AGENT, interactiveAgent, type Agent } from "./agents";
import { CONNECTION_NAME, type LoginProvider } from "./providers";
import { keyringOf } from "./settings";
import { openColumn, type Keyring } from "./vault";
import { log } from "./log";
import { storeRefreshedLogin } from "./logins";
import { loginReadBack, sessionInner, sessionPlacement, tmuxAttachCommand, tmuxStartCommand } from "./launch";
import { RepoUrl } from "../../src/session/workspace.ts";
import { PermissionMode } from "../../src/agent/approvals.ts";
import { SshAttach, SshRequest } from "../../src/contract/sessions.ts";
import type { SandboxDriver } from "./e2b";
import type { Env } from "./env";

/** POST /agent-session. The machine is named; `resume` continues a session on it, and then `repo` is not taken. */
export const AgentSessionStart = z.strictObject({
  name: CONNECTION_NAME,
  agent: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  repo: RepoUrl.optional(),
  resume: z.uuid().optional(),
});
export type AgentSessionStart = z.infer<typeof AgentSessionStart>;

/** POST /agent-session/end: the machine and the session whose login is read back. */
export const AgentSessionEnd = z.strictObject({ name: CONNECTION_NAME, session: z.uuid() });

/** What the start answers, as the local server's SessionStart (src/session/interactive.ts). */
export interface SessionStarted {
  command: string;
  sandboxId: string;
  provider: MachineRow["provider"];
  notices: string[];
  session: string;
  attach: "pty";
}

/** The policy an interactive session is stored with. No approval hook runs in it: the person answers at the terminal, as the local one does. */
const INTERACTIVE_POLICY = PermissionMode.enum.ask;

/** Runs each step in order in the sandbox. False when the provider says the sandbox is gone; any other failure is a 502 and nothing more runs. */
async function runSteps(
  driver: SandboxDriver,
  apiKey: string,
  sandboxId: string,
  timeoutMinutes: number,
  steps: string[],
): Promise<boolean> {
  try {
    for (const step of steps) await driver.run(apiKey, sandboxId, step, timeoutMinutes);
    return true;
  } catch (err) {
    if (driver.isGone(err)) return false;
    throw new HttpError(502, "the sandbox provider did not answer; nothing was changed");
  }
}

/** The git setup of a user's connections, one binding each, and the connector name each binding is for. */
async function gitBindingsOf(user: UserStub, userId: string, keyring: Keyring): Promise<{ connector: string; binding: GitBinding }[]> {
  const bound: { connector: string; binding: GitBinding }[] = [];
  for (const connection of await user.gitConnections(userId)) {
    const binding = gitBindingOf(connection, keyring);
    if (binding) bound.push({ connector: connection.connector, binding });
  }
  return bound;
}

/**
 * POST /agent-session: starts an interactive session on a machine. The machine's sandbox is started if it has none. The login is copied in, the
 * git credentials are set, the workspace and the config dir are made, and Claude Code starts in a tmux session. The response names the session
 * and the attach path (`pty`). A session that resumes keeps its conversation; its tmux session is started again only when it is not running.
 */
export async function startInteractive(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const body = await jsonBody(ctx.request, AgentSessionStart);
  const user = userObject(ctx.env, userId);
  const machine = await user.machineNamed(userId, body.name);
  if (!machine) throw new HttpError(404, "not found");

  const old = body.resume === undefined ? null : await user.sessionRow(userId, body.resume);
  if (body.resume !== undefined && (old === null || old.machine_id !== machine.id)) throw new HttpError(404, "not found");
  if (old !== null && body.repo !== undefined) throw new HttpError(409, "a repo is set when a session starts, not when it resumes");
  if (old !== null && old.ended_at !== null) throw new HttpError(409, "this session has ended: start a new one");

  const agent = interactiveAgent(old?.agent ?? body.agent ?? DEFAULT_AGENT);
  if (agent === null) throw new HttpError(409, `${old?.agent ?? body.agent} has no interactive session in the cloud yet`);
  const model = body.model ?? agent.models[0]!.id;
  if (!agent.models.some((m) => m.id === model)) throw new HttpError(409, `${model} is not a model ${agent.label} runs`);

  const stored = await user.subscriptionSealed(userId, agent.provider);
  if (!stored) throw new HttpError(409, `no ${agent.label} login: add one with POST /subscriptions`);
  const login = openColumn(keyringOf(ctx.env), stored.sealed, stored.key_id);

  const running = await ensureRunning(ctx.env, user, userId, machine);
  const apiKey = await requireKey(ctx.env, user, userId, running);
  const driver = CLOUD_PROVIDERS[running.provider];
  const bound = await gitBindingsOf(user, userId, keyringOf(ctx.env));

  const session = old?.id ?? randomUUID();
  if (old === null) {
    await user.insertSession(userId, { id: session, machine_id: running.id, agent: agent.name, model, policy: INTERACTIVE_POLICY, repo: body.repo ?? null });
  }
  const repo = old === null ? (body.repo ?? null) : null;
  const steps = [
    ...(bound.length > 0 ? [gitScript(bound.map((entry) => entry.binding))!] : []),
    sessionPlacement({ session, repo, login }),
  ];
  const inner = sessionInner({ model, session, resume: old !== null });
  const start = tmuxStartCommand(session, inner);

  // The provider may have removed the sandbox since it was recorded. A new session gets a new one, as the local server gives it; a resumed
  // session's files and conversation were on that sandbox, so it is over.
  let target = running.provider_sandbox_id!;
  if (!(await runSteps(driver, apiKey, target, running.timeout_minutes, [...steps, start]))) {
    await user.clearSandbox(userId, running.id);
    if (old !== null) throw new HttpError(409, `the sandbox of ${body.name} was removed, so this session's conversation is gone: start a new session`);
    const fresh = await ensureRunning(ctx.env, user, userId, { ...running, state: null, provider_sandbox_id: null });
    target = fresh.provider_sandbox_id!;
    if (!(await runSteps(driver, apiKey, target, fresh.timeout_minutes, [...steps, start]))) {
      throw new HttpError(409, "the sandbox is gone at the provider");
    }
  }

  const notices = bound.map(({ connector }) => `${connector}: connected, 1 connection`);
  notices.push("tools: none, the cloud does not offer connector tools yet");
  const answer: SessionStarted = {
    command: tmuxAttachCommand(session, inner),
    sandboxId: target,
    provider: running.provider,
    notices,
    session,
    attach: "pty",
  };
  return Response.json(answer, { status: 201 });
}

/**
 * Reads a session's login back from its sandbox and stores it when the agent refreshed it. The stored login is replaced only while it is still
 * the one that was read, and only by a file that is that provider's login. Any failure keeps the stored login as it was, and the session has
 * already ended, so the caller still answers 204. A session that is not on this machine changes nothing.
 */
export async function readBackLogin(env: Env, user: UserStub, userId: string, machine: MachineRow, session: string): Promise<void> {
  const row = await user.sessionRow(userId, session);
  if (!row || row.machine_id !== machine.id) return;
  const agent: Agent | null = interactiveAgent(row.agent);
  if (agent === null || machine.provider_sandbox_id === null) return;
  const stored = await user.subscriptionSealed(userId, agent.provider);
  if (!stored) return;
  let apiKey: string;
  let readBack: string;
  try {
    apiKey = await requireKey(env, user, userId, machine);
    readBack = await CLOUD_PROVIDERS[machine.provider].run(apiKey, machine.provider_sandbox_id, loginReadBack(session), machine.timeout_minutes);
  } catch (err) {
    // The provider or the key failed: the stored login stays. The error's name is logged, never the login.
    log("error", "agent login read-back failed", { error: err instanceof Error ? err.name : "unknown" });
    return;
  }
  await storeRefreshedLogin(env, user, userId, agent.provider as LoginProvider, stored, readBack);
}

/**
 * POST /agent-session/ssh: the ssh attach of an interactive session. A sandbox provider with no ssh path answers 409, as the local server does
 * (src/session/terminal.ts sshAttach). The Worker's providers have none yet, so a session attaches by pty (terminal.ts).
 */
export async function sshAttach(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const body = await jsonBody(ctx.request, SshRequest);
  const user = userObject(ctx.env, userId);
  const machine = await user.machineNamed(userId, body.name);
  if (!machine) throw new HttpError(404, "not found");
  const session = await user.sessionRow(userId, body.session);
  if (!session || session.machine_id !== machine.id) throw new HttpError(404, "not found");
  const driver = CLOUD_PROVIDERS[machine.provider];
  if (driver.sshCredentials === undefined) throw new HttpError(409, `${machine.provider} has no ssh path for this session`);
  if (machine.provider_sandbox_id === null) throw new HttpError(409, `${machine.name} has no sandbox: start a session first`);
  const apiKey = await requireKey(ctx.env, user, userId, machine);
  const creds = await providerCall(driver, () => driver.sshCredentials!(apiKey, machine.provider_sandbox_id!, body.publicKey, machine.timeout_minutes));
  // The session's tmux session is named by its id (launch.ts tmuxStartCommand), so the attach runs that.
  return Response.json(SshAttach.parse({ ...creds, command: `tmux attach-session -t ${session.id}` }), { status: 201 });
}

/** POST /agent-session/end: reads the session's login back. The session's tmux session keeps running, as it does locally. 204 either way. */
export async function endInteractive(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const body = await jsonBody(ctx.request, AgentSessionEnd);
  const user = userObject(ctx.env, userId);
  const machine = await user.machineNamed(userId, body.name);
  if (!machine) throw new HttpError(404, "not found");
  await readBackLogin(ctx.env, user, userId, machine, body.session);
  return new Response(null, { status: 204 });
}
