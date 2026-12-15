// Config composed from the definitions: the env each connector's hooks see, and the connectors this process serves. One process runs the
// API and the gateway, so every connector key comes from config.json's connectors block (src/config.ts).

import type { Definition, Env } from "./definition.ts";

/** The env a definition's hooks see: only the keys it declares, so a hook cannot read another connector's. */
export const envOf = (def: Definition, cfg: Env): Env => Object.fromEntries(Object.keys(def.env).map((key) => [key, cfg[key]]));

/** The definitions this process serves: those with a host whose address is set. */
export const served = (defs: Definition[], cfg: Env): Definition[] => defs.filter((def) => def.host && cfg[def.host] !== undefined);
