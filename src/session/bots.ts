// Bots (P17.1): a name, a harness and a model, with no instructions and no YAML. The maker makes and edits one, and its chats use the
// one session it has. A harness is checked here, so a bot is never made on one that cannot run a turn.

import { z } from "zod";
import { harnessReady } from "../harness/proxied.ts";
import { HarnessName } from "../harness/spec.ts";
import { Slug } from "../sandbox/record.ts";
import type { BotRow } from "../storage/entities.ts";
import { ConflictError, createBot, getBot, setBot, type Db } from "../storage/store.ts";
import { resolveModel } from "./resolve.ts";
import { EpochConfig, requestRotation } from "../memory/epochs.ts";

/** P17.1 D1: the bot's name, unique in the org. */
export const BotName = Slug;

/** P17.1 D5: the harness and model a bot runs on, both required. */
export const BotSpec = z.strictObject({ harness: HarnessName, model: z.string().min(1) });
export type BotSpec = z.infer<typeof BotSpec>;
export const BotCreate = BotSpec.extend({ name: BotName });
export type BotCreate = z.infer<typeof BotCreate>;

/**
 * P17.1 D5: the model must be an enabled row of the models table, and it must run on the bot's harness. A harness that has no model
 * credential yet (P10.1 D6) is refused, so no bot is made on it.
 */
async function checkSpec(db: Db, spec: BotSpec): Promise<void> {
  const model = await resolveModel(db, spec.model);
  if (model.harness !== spec.harness) throw new ConflictError(`${spec.model} runs on ${model.harness}, not ${spec.harness}: agentbase models lists them`);
  if (!harnessReady(spec.harness)) throw new ConflictError(`${spec.harness} has no model credential yet, so it cannot run a bot (P10.1 D6)`);
}

export async function makeBot(db: Db, org: string, user: string, input: BotCreate): Promise<BotRow> {
  await checkSpec(db, input);
  await createBot(db, org, user, input);
  return getBot(db, org, user, input.name);
}

/** P17.1 D1, D5: changes a bot's harness and model. Its session's model follows, and the next turn uses it (G3). */
export async function editBot(db: Db, org: string, user: string, name: string, input: BotSpec, context: EpochConfig): Promise<BotRow> {
  const before = await getBot(db, org, user, name);
  await checkSpec(db, input);
  await setBot(db, org, user, before, input);
  // P17.3 D2: a harness change starts the session's next epoch, so the other harness opens with a brief, not a bare prompt.
  if (before.harness !== input.harness && before.session_id) await requestRotation(db, context, before.session_id);
  return getBot(db, org, user, name);
}
