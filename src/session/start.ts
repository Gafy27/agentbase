// Starting a session and changing its model (P1.3 D1, P14.1 D1, D3, D7, D11). The automation, sandbox and model are resolved here, and
// the store writes them with the first message.

import { z } from "zod";
import { HARNESSES } from "../agent-spec/index.ts";
import { appendEvent, audit, automationVersion, createSession, getSession, many, one, setSessionModel, type Db } from "../storage/store.ts";
import { Session } from "../storage/entities.ts";
import { resolveModel, resolveSandbox, type SandboxRequest } from "./resolve.ts";

export interface SessionStart {
  text: string;
  key?: string;
  user: string | null;
  /** P14.1 D7: the automation to apply, by name. Absent for a session with none. */
  agent?: string;
  sandbox?: SandboxRequest;
  model?: string;
}

/** P1.3 D1, P14.1 D1: a session with the first message. A repeated idempotency key returns the session it made the first time. */
export async function startSession(db: Db, org: string, s: SessionStart): Promise<Session> {
  if (s.key) {
    const [first] = await many(db, Session, "SELECT * FROM sessions WHERE org_id = $1 AND idempotency_key = $2", [org, s.key]);
    if (first) return first;
  }
  const automation = s.agent === undefined ? null : await automationVersion(db, org, s.agent);
  const model = await resolveModel(db, s.model ?? automation?.model ?? undefined);
  const placement = await resolveSandbox(db, org, s.sandbox);
  return createSession(db, org, { text: s.text, key: s.key, user: s.user, version: automation?.id ?? null, model: model.id, placement });
}

/**
 * P14.1 D11: sets the model of a session. The next message runs on it; a running turn keeps the one it started with. Changing to the
 * other harness starts that harness without the earlier conversation, and the session says so. The change is audited (L5).
 */
export async function changeModel(db: Db, org: string, id: string, requested: string, actor: string): Promise<Session> {
  const before = await getSession(db, org, id);
  const next = await resolveModel(db, requested);
  const { harness: from } = await one(db, z.object({ harness: z.enum(HARNESSES) }), "SELECT harness FROM models WHERE id = $1", [before.model]);
  const changedHarness = from !== next.harness;
  const session = await setSessionModel(db, org, id, next.id, changedHarness);
  await audit(db, org, actor, "session.model", id, { from: before.model, to: next.id });
  const reason = `model is now ${next.id}${changedHarness ? "; the new harness starts without the earlier conversation" : ""}`;
  await appendEvent(db, org, id, { kind: "session_status", payload: { status: session.status, reason } });
  return session;
}
