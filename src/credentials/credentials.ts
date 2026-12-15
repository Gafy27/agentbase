// Run credentials. Values live only in the secret store; this file holds the references, the choice between
// them, the fetch just before a run, and the scrub that keeps a value out of stored events.
// Not here, because each waits on an open decision: the secret manager itself, the subscription login service
// (owner-only), the ChatGPT refresh, and the model proxy and its wiring into the worker.

import { z } from "zod";

/**
 * A model provider is the name an agent's login is stored under (AgentLogin.provider). It is not a fixed list here: each agent names its own
 * in src/agents/<name>/index.ts, and src/agents/registry.ts checks that a login's provider is one an agent takes.
 */
export const ModelProvider = z.string().regex(/^[a-z][a-z0-9-]*$/, "a provider name is lowercase letters, digits and dashes");
export type ModelProvider = z.infer<typeof ModelProvider>;

/** a subscription belongs to one person; an API key belongs to the org. */
export const CredentialRef = z.object({
  kind: z.enum(["api_key", "subscription"]),
  provider: ModelProvider,
  /** Where the secret store keeps the value. Postgres keeps this path, never the value. */
  path: z.string().min(1),
});
export type CredentialRef = z.infer<typeof CredentialRef>;

export class NoCredentialError extends Error {}

/** Who pays for a turn: the sender's own subscription, or the org's key for the provider. */
export const Payer = z.enum(["subscription", "api_key"]);
export type Payer = z.infer<typeof Payer>;

/**
 * the sender's live subscription pays when they have one; otherwise the org's key pays;
 * otherwise nothing does, and the turn fails before any sandbox is created.
 */
export function payerFor(c: { subscription: boolean; api_key: boolean }): Payer | null {
  if (c.subscription) return "subscription";
  return c.api_key ? "api_key" : null;
}

/** the secret manager, as a port. there is no production adapter yet; tests use a Map. */
export interface SecretStore {
  get(path: string): Promise<string | null>;
}

/** read just before a run and held only for it. A missing value is an error, never an empty credential. */
export async function loadCredential(store: SecretStore, ref: CredentialRef): Promise<string> {
  const value = await store.get(ref.path);
  if (!value) throw new NoCredentialError(`the secret store has no value at ${ref.path}`);
  return value;
}

const REDACTED = "[redacted]";

/**
 * replaces every exact occurrence of each value, in every string of `data` (keys and non-strings stay as they are).
 * It catches an agent echoing its environment; it does not catch a transformed value.
 */
export function scrub<T>(data: T, values: readonly string[]): T {
  const secrets = values.filter((v) => v.length > 0);
  const walk = (x: unknown): unknown =>
    typeof x === "string" ? secrets.reduce((text, v) => text.replaceAll(v, REDACTED), x)
    : Array.isArray(x) ? x.map(walk)
    : x !== null && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v)]))
    : x;
  return walk(data) as T;
}
