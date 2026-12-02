// Run credentials (P3.3). Values live only in the secret store (D1); this file holds the references, the choice between
// them (D4), the fetch just before a run (D1), and the scrub that keeps a value out of stored events (D6).
// Not here, because each waits on an open decision: the secret manager itself (Q13), the subscription login service
// (Q14, owner-only), the ChatGPT refresh (Q16, B-19), and the model proxy and its wiring into the worker (D3).

import { z } from "zod";
import type { Harness } from "../agent-spec/index.ts";

export const ModelProvider = z.enum(["anthropic", "openai"]);
export type ModelProvider = z.infer<typeof ModelProvider>;

/** P10.1 D6: the providers the model proxy has a profile for. OpenAI joins when an API key can be stored for it. */
export const ProxiedProvider = ModelProvider.extract(["anthropic"]);
export type ProxiedProvider = z.infer<typeof ProxiedProvider>;

/** P10.1 D11, L7: the people whose subscription may be routed through the proxy, as a comma-separated list of user ids. */
export const SubscriptionUsers = z.string().default("").transform((s) => s.split(",").map((id) => id.trim()).filter(Boolean)).pipe(z.array(z.uuid()));

/** The provider each harness talks to. Typed as a full Record, so a new harness cannot ship without one. */
const HARNESS_PROVIDER: Record<Harness, ModelProvider> = { "claude-code": "anthropic", codex: "openai" };

/** D2: a subscription belongs to one person (the API key that connected it); an API key belongs to the org. */
export const CredentialRef = z.object({
  kind: z.enum(["api_key", "subscription"]),
  provider: ModelProvider,
  /** Where the secret store keeps the value (D1). Postgres keeps this path, never the value. */
  path: z.string().min(1),
});
export type CredentialRef = z.infer<typeof CredentialRef>;

export class NoCredentialError extends Error {}

/**
 * D4: the subscription for the harness's provider wins (Q15, proposed option A); else the org API key for it; else the
 * run cannot start. `owned` must already be limited to the session's own API key (D2).
 */
export function pickCredential(harness: Harness, owned: CredentialRef[]): CredentialRef {
  const provider = HARNESS_PROVIDER[harness];
  const match = owned.find((c) => c.provider === provider && c.kind === "subscription")
    ?? owned.find((c) => c.provider === provider && c.kind === "api_key");
  if (!match) throw new NoCredentialError(`no ${provider} credential: add a ${provider} API key or connect a ${provider} subscription`);
  return match;
}

/** D1: the secret manager, as a port. Q13 is open, so there is no real adapter yet; tests use a Map. */
export interface SecretStore {
  get(path: string): Promise<string | null>;
}

/** D1: read just before a run and held only for it. A missing value is an error, never an empty credential. */
export async function loadCredential(store: SecretStore, ref: CredentialRef): Promise<string> {
  const value = await store.get(ref.path);
  if (!value) throw new NoCredentialError(`the secret store has no value at ${ref.path}`);
  return value;
}

const REDACTED = "[redacted]";

/**
 * D6: replaces every exact occurrence of each value, in every string of `data` (keys and non-strings stay as they are).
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
