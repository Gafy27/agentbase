// The service ADEs the server runs and pairs (src/ades/core.ts). Adding one is its folder and one line here.

import { z } from "zod";
import type { ServiceAdeDef } from "./core.ts";
import { t3 } from "./t3/index.ts";

export const SERVICE_ADES: readonly ServiceAdeDef[] = [t3];

const NAMES = SERVICE_ADES.map((a) => a.name);
const duplicate = NAMES.find((name, i) => NAMES.indexOf(name) !== i);
if (duplicate !== undefined) throw new Error(`two service ADEs share the name ${duplicate}`);

/** The names a route may give. */
export const ServiceAdeName = z.enum(NAMES as [string, ...string[]]);

/** The service ADE with this name. Throws when there is none. */
export const serviceAdeNamed = (name: string): ServiceAdeDef => {
  const def = SERVICE_ADES.find((a) => a.name === name);
  if (!def) throw new Error(`no service ADE named ${name}`);
  return def;
};
