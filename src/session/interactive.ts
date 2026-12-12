// An interactive Claude Code session on a named InstaBox sandbox (P18.2). The server checks, makes the session and its message, and plans
// the launch. The CLI runs the returned command and renews the lease until it ends. A session's placeholders work only while its lease does.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { payerFor } from "../credentials/credentials.ts";
import { harnessAdapters } from "../harness/index.ts";
import { PROXIED } from "../harness/proxied.ts";
import { ClaudeSessionStart } from "../storage/entities.ts";
import { audit, ConflictError, createInteractiveSession, ForbiddenError, many, NotFoundError, one, payers, type Db } from "../storage/store.ts";
import { endTurn, renewLease } from "../worker/queue.ts";
import { launchCommand, noPayerReason, planLaunch, type LaunchConfig } from "./launch.ts";
import { resolveModel } from "./resolve.ts";

export type InteractiveConfig = LaunchConfig & { leaseMs: number };

const Machine = z.object({ id: z.uuid(), provider: z.string(), state: z.string().nullable(), provider_sandbox_id: z.string().nullable() });

/**
 * P18.2 D1: starts a session on a named sandbox. Each refusal is checked before any row exists. The sandbox must be running, because
 * the server has no provider key to start it; a message to its session starts it.
 */
export async function startClaudeSession(db: Db, cfg: InteractiveConfig, org: string, user: string, name: string, requested?: string): Promise<ClaudeSessionStart> {
  const [machine] = await many(db, Machine,
    "SELECT id, provider, state, provider_sandbox_id FROM machines WHERE org_id = $1 AND name = $2 AND state IS DISTINCT FROM 'destroyed'", [org, name]);
  if (!machine) throw new NotFoundError(`no sandbox named ${name}: agentbase sandbox apply <file> first`);
  if (machine.provider !== "instabox") throw new ConflictError("the interactive shell is InstaBox only");
  if (machine.state !== "running" || !machine.provider_sandbox_id) {
    throw new ConflictError(`sandbox ${name} is ${machine.state ?? "not started"}: send a message to a session on it first`);
  }
  const proxied = PROXIED["claude-code"];
  if (!proxied) throw new ConflictError("claude-code has no model credential");
  if (!payerFor(await payers(db, org, user, proxied.provider))) throw new ForbiddenError(noPayerReason(proxied.provider));
  const model = await resolveModel(db, requested);
  if (model.harness !== "claude-code") throw new ConflictError(`${model.id} does not run Claude Code`);

  // D6: a new session has no conversation yet, so its id is minted here and stored with it, and the launch starts it under that id.
  const harnessSession = randomUUID();
  const { session_id: session, message_id: message } = await createInteractiveSession(db, org,
    { user, model: model.id, machine: machine.id, harnessSession, leaseMs: cfg.leaseMs });
  // The named sandbox is shared (P5.1 D1), so the launch takes org connections only (P14.1 D5), as a turn on it does.
  const plan = await planLaunch(db, cfg, {
    org, session, message, user, harness: "claude-code", model: model.id, bot: null, shared: true, text: null, brief: null, harness_session_id: harnessSession,
  });
  if (plan.audit.connections.length) await audit(db, org, user, "session.connections", session, plan.audit);
  const command = launchCommand(harnessAdapters["claude-code"], plan, { mode: "interactive", harnessSession: { id: harnessSession, resume: false } });
  return ClaudeSessionStart.parse({
    sessionId: session, messageId: message, command, leaseSeconds: cfg.leaseMs / 1000, notices: plan.notices, sandboxId: machine.provider_sandbox_id,
  });
}

/** D4: the person's own interactive message. Another person's, a turn's or an unknown one is not found. */
const ownedMessage = (db: Db, id: string, user: string) =>
  one(db, z.object({ id: z.uuid() }), "SELECT id FROM messages WHERE id = $1 AND kind = 'interactive' AND user_id = $2", [id, user]);

/** D4: extends the lease. A session that has ended cannot renew it, so the CLI learns to stop. */
export async function renewClaudeSession(db: Db, cfg: InteractiveConfig, id: string, user: string): Promise<void> {
  await ownedMessage(db, id, user);
  if ((await renewLease(db, id, user, cfg.leaseMs)) === null) throw new ConflictError("this session has ended: start it again");
}

/** D4: ends the session. Ending it again changes nothing, so a retried end is safe. */
export async function endClaudeSession(db: Db, id: string, user: string): Promise<void> {
  await ownedMessage(db, id, user);
  await endTurn(db, id, user, { message: "done", session: "idle" });
}
