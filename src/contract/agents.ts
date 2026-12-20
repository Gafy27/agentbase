// Agents and their logins. An agent is the CLI the host runs (claude, codex, grok). A login is a subscription's credential file, which is
// copied into the sandboxes; its value is never listed.

import { z } from "zod";

export const AgentModel = z.object({ id: z.string().min(1), name: z.string().min(1) });
export const AgentEntry = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  binary: z.string().min(1),
  /** The provider the agent's login is stored under. */
  provider: z.string().min(1),
  /** Whether the agent may use an API key in place of a login. */
  apiKey: z.boolean(),
  models: z.array(AgentModel),
});
export type AgentEntry = z.infer<typeof AgentEntry>;
export const Agents = z.array(AgentEntry);

/** GET /subscriptions: a login still in date. */
export const Subscription = z.object({ provider: z.string().min(1), expires_at: z.string() });
export const Subscriptions = z.array(Subscription);

/** POST /subscriptions: the login's file, as the agent reads it. The value is stored sealed and never returned. */
export const SubscriptionAdd = z.strictObject({ provider: z.string().min(1), credentials: z.string().min(1) });
export const SubscriptionSaved = Subscription;
