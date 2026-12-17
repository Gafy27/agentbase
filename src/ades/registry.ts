// Every ADE the server knows, in one list. An ADE is one folder (src/ades/<name>/) and one line here. Two kinds:
//   pair      an app installed on the sandbox as a service and paired with the desktop app by a link (core.ts, T3 Code and Orca)
//   terminal  an app that runs in the sandbox's terminal, opened from this computer (terminal.ts, Herdr and Amp)
// The API lists this list (GET /ades), so the desktop app keeps no copy of it. Names are checked here, once, and a name is a zod enum.

import { z } from "zod";
import type { Config } from "../config.ts";
import type { AdeRelay, ServiceAdeDef } from "./core.ts";
import type { TerminalAdeDef } from "./terminal.ts";
import { t3 } from "./t3/index.ts";
import { orca } from "./orca/index.ts";
import { herdr } from "./herdr/index.ts";
import { amp } from "./amp/index.ts";

export const AdeKind = z.enum(["pair", "terminal"]);
export type AdeKind = z.infer<typeof AdeKind>;

export type AdeDef = ServiceAdeDef | TerminalAdeDef;

/** Every ADE, in the order the desktop app lists them. */
export const ADES: readonly AdeDef[] = [t3, orca, herdr, amp];

const names = ADES.map((a) => a.name);
const duplicate = names.find((name, i) => names.indexOf(name) !== i);
if (duplicate !== undefined) throw new Error(`two ADEs share the name ${duplicate}`);

/** The name of every ADE, as a zod enum: a route names one with it. */
export const AdeName = z.enum(names as [string, ...string[]]);

/** The paired apps, which the desktop app installs and pairs. */
export const PAIR_ADES: readonly ServiceAdeDef[] = ADES.filter((a): a is ServiceAdeDef => a.kind === "pair");
/** The terminal ADEs, which `apps/ade` opens in a terminal. */
export const TERMINAL_ADES: readonly TerminalAdeDef[] = ADES.filter((a): a is TerminalAdeDef => a.kind === "terminal");

/** The name of every paired app, as a zod enum: a route that installs or pairs one takes it. */
export const PairAdeName = z.enum(PAIR_ADES.map((a) => a.name) as [string, ...string[]]);

/** The paired app with this name. Throws, and names the ones there are, when there is none. */
export function pairAdeNamed(name: string): ServiceAdeDef {
  const def = PAIR_ADES.find((a) => a.name === name);
  if (!def) throw new Error(`no paired ADE named ${name}: the ones there are ${PAIR_ADES.map((a) => a.name).join(", ")}`);
  return def;
}

/** The terminal ADE with this name. Throws, and names the ones there are, when there is none. */
export function terminalAdeNamed(name: string): TerminalAdeDef {
  const def = TERMINAL_ADES.find((a) => a.name === name);
  if (!def) throw new Error(`no terminal ADE named ${name}: the ones there are ${TERMINAL_ADES.map((a) => a.name).join(", ")}`);
  return def;
}

/**
 * One relay per paired app that has one, created once by the server. Creating a relay checks its settings, so a block in config that is not
 * valid stops the server at start rather than at the first pairing.
 */
export function relayHubsOf(cfg: Config, key: Buffer): Map<string, AdeRelay> {
  return new Map(PAIR_ADES.flatMap((def) => (def.relay ? [[def.name, def.relay.create(cfg, key)] as const] : [])));
}
