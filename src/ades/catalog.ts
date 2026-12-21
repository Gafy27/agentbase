// Every ADE's definition, without its host: the facts both hosts list and install from. The Worker reads this list (GET /ades, install and
// pair); the local server reads it through registry.ts, which adds each paired app's host (its desktop version and relay). Host-free: it
// imports no node-only module, so the Worker can load it.

import type { ServiceAdeDef } from "./core.ts";
import type { TerminalAdeDef } from "./terminal.ts";
import { t3 } from "./t3/index.ts";
import { orca } from "./orca/index.ts";
import { herdr } from "./herdr/index.ts";
import { amp } from "./amp/index.ts";

export type CatalogAdeDef = ServiceAdeDef | TerminalAdeDef;

/** Every ADE, in the order the desktop app lists them. An ADE is one folder (src/ades/<name>/) and one line here. */
export const ADE_CATALOG: readonly CatalogAdeDef[] = [t3, orca, herdr, amp];
