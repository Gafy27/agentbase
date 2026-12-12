// Starting a session and changing its model (P1.3 D1, P14.1 D1, D3, D11; P17.1 D4, D5). A bot has one session: its first chat makes it,
// and every later chat sends to it. The model, sandbox and bot are resolved here, and the store writes them with the first message.

import { z } from "zod";
import {
  appendEvent, audit, ConflictError, createSession, getBot, getBotById, getSession, many, NotFoundError, one, PG_UNIQUE_VIOLATION, sendMessage,
  setBot, setSessionModel, type Db,
} from "../storage/store.ts";
import { Session } from "../storage/entities.ts";
import { HarnessName } from "../harness/spec.ts";
import { resolveModel, resolveSandbox, type SandboxRequest } from "./resolve.ts";

export interface SessionStart {
  text: string;
  key?: string;
  user: string | null;
  /** P17.3 D4: how many messages may wait behind a running turn (AGENTBASE_QUEUE_CAP). */
  queueCap: number;
  /** P17.1 D4: the bot to chat with, by name. Absent for a session with none. */
  bot?: string;
  sandbox?: SandboxRequest;
  model?: string;
}

/** P1.3 D1, P14.1 D1, P17.1 D4: a session with the first message. A repeated idempotency key returns the session it made the first time. */
export async function startSession(db: Db, org: string, s: SessionStart): Promise<Session> {
  if (s.key) {
    const [first] = await many(db, Session, "SELECT * FROM sessions WHERE org_id = $1 AND idempotency_key = $2", [org, s.key]);
    if (first) return first;
  }
  if (s.bot !== undefined) return chatWithBot(db, org, { ...s, bot: s.bot });
  const model = await resolveModel(db, s.model);
  const placement = await resolveSandbox(db, org, s.sandbox);
  return createSession(db, org, { text: s.text, key: s.key, user: s.user, bot: null, model: model.id, placement });
}

/**
 * P17.1 D3, D4: a bot is its maker's, so only the maker reaches it. Its first chat makes the session, on the bot's model and the sandbox
 * named here. Later chats send to that session; a model in the request is refused, since the bot's model is set on the bot (D5).
 */
async function chatWithBot(db: Db, org: string, s: SessionStart & { bot: string }): Promise<Session> {
  if (s.user === null) throw new NotFoundError(`no bot named ${s.bot}: agentbase bot list`);
  const bot = await getBot(db, org, s.user, s.bot);
  if (bot.session_id) {
    if (s.model !== undefined) throw new ConflictError(`${bot.name} runs ${bot.model}: change it with agentbase bot edit ${bot.name}, not on a message`);
    await sendMessage(db, org, bot.session_id, s.text, s.key, s.user, s.queueCap);
    return getSession(db, org, bot.session_id);
  }
  const placement = await resolveSandbox(db, org, s.sandbox);
  try {
    return await createSession(db, org, { text: s.text, key: s.key, user: s.user, bot: bot.id, model: bot.model, placement });
  } catch (err) {
    if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new ConflictError(`${bot.name} got its session a moment ago: send the message again`);
    throw err;
  }
}

/**
 * P14.1 D11: sets the model of a session. The next message runs on it; a running turn keeps the one it started with. Changing to the other
 * harness starts that harness without the earlier conversation, and the session says so. The change is audited (L5). A bot's session
 * changes its bot, and only within the bot's harness (P17.1 D5).
 */
export async function changeModel(db: Db, org: string, id: string, requested: string, actor: string): Promise<Session> {
  const before = await getSession(db, org, id);
  const next = await resolveModel(db, requested);
  const { harness: from } = await one(db, z.object({ harness: HarnessName }), "SELECT harness FROM models WHERE id = $1", [before.model]);
  const changedHarness = from !== next.harness;
  let session: Session;
  if (before.bot_id) {
    if (changedHarness) throw new ConflictError(`${next.id} runs on ${next.harness}: a bot stays on ${from}, so make another bot for ${next.harness}`);
    await setBot(db, org, actor, await getBotById(db, org, before.bot_id), { harness: next.harness, model: next.id });
    session = await getSession(db, org, id);
  } else {
    session = await setSessionModel(db, org, id, next.id, changedHarness);
    await audit(db, org, actor, "session.model", id, { from: before.model, to: next.id });
  }
  const reason = `model is now ${next.id}${changedHarness ? "; the new harness starts without the earlier conversation" : ""}`;
  await appendEvent(db, org, id, { kind: "session_status", payload: { status: session.status, reason } });
  return session;
}
