// Agent sessions (src/api/routes.ts). An agent runs on a machine from the CLI, the desktop or an editor (ACP). A headless session
// (POST /agent-sessions) takes turns, and its events stream as server-sent events. An interactive one (POST /agent-session) returns the
// command the CLI runs in the sandbox. The cloud host does not run these yet (the cloud handoff contract, Q3, now only in git history).

import { z } from "zod";
import { MachineName, MachineKind } from "./machines.ts";

export const SessionId = z.uuid();
export const SessionParams = z.object({ id: z.string().min(1) });
export const MachineParams = z.object({ id: z.string().min(1) });

export const PermissionMode = z.enum(["ask", "edits", "all"]);
export const TurnState = z.enum(["running", "done", "cancelled", "failed"]);
export const Decision = z.enum(["allow", "deny"]);

const ModelEntry = z.object({ id: z.string().min(1), name: z.string().min(1) });

/** GET /machines/:id/sessions: one session on the machine, newest first. */
export const AgentSession = z.object({
  id: SessionId,
  machine_id: z.string().nullish(),
  agent: z.string().min(1),
  repo: z.string().nullable(),
  model: z.string().nullable(),
  policy: PermissionMode,
  ended_at: z.string().nullable(),
  created_at: z.string(),
});
export const AgentSessions = z.array(AgentSession);

/**
 * POST /agent-sessions: a headless session on a machine, made with its first turn's options. Its project is a repo URL, or a git bundle of one
 * commit (base64) with the commit it is based on; never both. Unknown fields are dropped (the ACP adapter sends more than the routes read).
 */
export const SessionCreate = z
  .looseObject({
    machine: MachineName,
    agent: z.string().min(1).optional(),
    repo: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    policy: PermissionMode.default("ask"),
    bundle: z.base64().optional(),
    base_sha: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
    patch: z.base64().optional(),
  })
  .refine((b) => b.repo === undefined || b.bundle === undefined, "a session starts from a repo URL or a bundle, not both")
  .refine((b) => b.patch === undefined || b.bundle !== undefined, "a patch of uncommitted changes comes with the bundle of its commit")
  .refine((b) => (b.bundle === undefined) === (b.base_sha === undefined), "a bundle comes with its base_sha, and a base_sha with a bundle");

/** POST /agent-sessions: the session made, its machine, and the models its agent runs. */
export const SessionCreated = z.object({ id: SessionId, machine: z.object({ name: MachineName, kind: MachineKind, state: z.string() }), model: z.string(), models: z.array(ModelEntry) });
export type SessionCreated = z.infer<typeof SessionCreated>;

/** GET /agent-sessions/:id: the model the session's next turn runs, and the models its agent runs. */
export const SessionState = z.object({ id: SessionId, model: z.string(), models: z.array(ModelEntry) });

/** POST /agent-sessions/:id/model. */
export const SessionModel = z.strictObject({ model: z.string().min(1) });

/** POST /agent-sessions/:id/turns: the prompt. The reply names the turn and its state. */
export const TurnPrompt = z.strictObject({ text: z.string().min(1) });
export const TurnStarted = z.object({ turn: z.uuid(), state: TurnState });

/** POST /agent-sessions/:id/approvals: the answer to one approval request (src/agent/approvals.ts). */
export const SessionApproval = z.strictObject({ request: z.string().regex(/^[0-9a-f]{16}$/), decision: Decision });

/** GET /agent-sessions/:id/events?after=&turn=: where the stream starts, and the turn it follows. */
export const EventsQuery = z.object({ after: z.coerce.number().int().nonnegative().default(0), turn: z.uuid().optional() });

/** POST /agent-session: an interactive session on a machine. `resume` names an earlier session to pick up. */
export const InteractiveStart = z.strictObject({
  name: MachineName,
  agent: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  resume: z.uuid().optional(),
});
/** The interactive session started: the command to run in the sandbox, and how the CLI attaches to it. */
export const SessionStart = z.object({
  command: z.string(),
  sandboxId: z.string(),
  provider: z.string(),
  notices: z.array(z.string()),
  session: z.string(),
  attach: z.enum(["pty", "ssh"]).nullable(),
});
export type SessionStart = z.infer<typeof SessionStart>;

/** POST /agent-session/end: the session's end, after which the login the agent refreshed is read back. */
export const InteractiveEnd = z.strictObject({ name: MachineName, session: SessionId });

/** POST /agent-session/ssh: the CLI's public key, for credentials to its ssh session. */
export const SshRequest = z.strictObject({ name: MachineName, session: SessionId, publicKey: z.string().min(1) });
export const SshAttach = z.object({
  host: z.string().min(1),
  port: z.number().int().positive(),
  username: z.string().min(1),
  certificate: z.string().min(1).optional(),
  knownHostsLine: z.string().min(1),
  command: z.string().min(1),
});
export type SshAttach = z.infer<typeof SshAttach>;

/** POST /machines/:id/check: a machine's check: its state, and each cause that would stop an agent session starting. */
export const MachineCheckQuery = z.object({ agent: z.string().min(1).optional() });
