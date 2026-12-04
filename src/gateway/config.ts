// Config composed from the definitions (P15.2 D7). A process gets the env keys its role may read, and no other: only the proxy reads a
// connector's signing key. A key marked `needed` must be set when its connector's host is set, checked here for each role.

import { z } from "zod";
import type { Definition, Env, Role } from "./definition.ts";

/** The zod shape of the keys one role reads, from every definition. A `needed` key is optional here and checked by envRules. */
export function envShape(role: Role, defs: Definition[]): Record<string, z.ZodType> {
  const shape: Record<string, z.ZodType> = {};
  for (const def of defs) {
    for (const [key, entry] of Object.entries(def.env)) {
      if (entry.roles.includes(role)) shape[key] = entry.needed ? entry.schema.optional() : entry.schema;
    }
  }
  return shape;
}

/** The rule that a host's needed keys are set when the host is. Use with `superRefine` on the object that holds envShape. */
export function envRules(role: Role, defs: Definition[]) {
  return (cfg: Env, ctx: z.RefinementCtx): void => {
    for (const def of defs) {
      if (!def.host || !def.env[def.host]?.roles.includes(role) || cfg[def.host] === undefined) continue;
      for (const [key, entry] of Object.entries(def.env)) {
        if (entry.needed && entry.roles.includes(role) && cfg[key] === undefined) {
          ctx.addIssue({ code: "custom", path: [key], message: `${key} is needed when ${def.host} is set` });
        }
      }
    }
  };
}

/** The env a definition's hooks see: only the keys it declares, so a hook cannot read another connector's (D5). */
export const envOf = (def: Definition, cfg: Env): Env => Object.fromEntries(Object.keys(def.env).map((key) => [key, cfg[key]]));

/**
 * One process's config: its own keys and every connector key its role may read, checked together (D7). The output is typed by the own
 * keys, and the connector keys read as unknown; each connector's hooks parse their own.
 */
export function processEnv<S extends z.ZodRawShape>(role: Role, own: S, defs: Definition[], check?: (cfg: Env, ctx: z.RefinementCtx) => void) {
  const schema = z.object({ ...own, ...envShape(role, defs) }).superRefine((cfg, ctx) => {
    envRules(role, defs)(cfg, ctx);
    check?.(cfg, ctx);
  });
  return schema as unknown as z.ZodType<z.output<z.ZodObject<S>> & Env>;
}

/** The definitions this process serves: those with a host whose address is set. */
export const served = (defs: Definition[], cfg: Env): Definition[] => defs.filter((def) => def.host && cfg[def.host] !== undefined);
