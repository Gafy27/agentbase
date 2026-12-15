// Model logins: the name a login is stored under, and the scrub that keeps a secret's value out of stored events. The values
// themselves are sealed in the database (src/credentials/vault.ts) and opened only just before they are placed in a sandbox.

import { z } from "zod";

/**
 * A model provider is the name an agent's login is stored under (AgentLogin.provider). It is not a fixed list here: each agent names its own
 * in src/agents/<name>/index.ts, and src/agents/registry.ts checks that a login's provider is one an agent takes.
 */
export const ModelProvider = z.string().regex(/^[a-z][a-z0-9-]*$/, "a provider name is lowercase letters, digits and dashes");
export type ModelProvider = z.infer<typeof ModelProvider>;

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
