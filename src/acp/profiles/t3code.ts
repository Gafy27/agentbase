// T3 Code (design 5.1): one card per machine. Its thread modes map to the card's permission value (design 4.6); the card is the starting
// point, not logic in the adapter.

import { z } from "zod";
import { PermissionMode } from "../../agent/approvals.ts";
import { acpArgs, COMMAND, keepCwd, type ClientProfile } from "./profile.ts";

export const T3Mode = z.enum(["supervised", "auto_accept_edits", "auto", "full_access"]);
export type T3Mode = z.infer<typeof T3Mode>;

const { ask, all } = PermissionMode.enum;
/** The card to use for each T3 thread mode. Full access is the only mode that needs its own card, because `all` is per command. */
export const T3_CARD: Record<T3Mode, PermissionMode> = {
  [T3Mode.enum.supervised]: ask,
  [T3Mode.enum.auto_accept_edits]: ask,
  [T3Mode.enum.auto]: ask,
  [T3Mode.enum.full_access]: all,
};

/** T3 Code's card for one machine: the executable and its arguments, one row each (design 5.1). */
export const t3Card = (machine: string, permissions?: PermissionMode) => ({ executable: COMMAND, args: acpArgs(machine, permissions) });

/** T3 negotiates ACP v2 preview and falls back to v1; the adapter answers 1 (design 5.1). */
export const t3code: ClientProfile = { id: "t3code", preferredVersion: 1, defaults: { permissions: ask }, normalizeCwd: keepCwd };
