// ADEs: the apps that run on a machine and are paired from the desktop app (a paired app), or opened in a terminal on this computer.

import { z } from "zod";

const PairApp = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  kind: z.literal("pair"),
  /** Where in the app the machine is listed, for a delete's note. */
  removeFrom: z.string().min(1),
  /** The scheme of the pairing link: the only link the desktop opens besides web links. */
  scheme: z.string().regex(/^[a-z][a-z0-9+.-]*$/),
  /** The version of the desktop app on this computer, or null when it is not installed. */
  desktop: z.string().nullable(),
  /** Where the link is pasted, for an app that does not open its own links (Orca); null: the link is opened. */
  pasteInto: z.string().min(1).nullable(),
});
const TerminalApp = z.object({ name: z.string().min(1), label: z.string().min(1), kind: z.literal("terminal") });

export const Ade = z.discriminatedUnion("kind", [PairApp, TerminalApp]);
export type Ade = z.infer<typeof Ade>;
export type PairAde = Extract<Ade, { kind: "pair" }>;
export type TerminalAde = Extract<Ade, { kind: "terminal" }>;
export const Ades = z.array(Ade);

/** POST /machines/:id/install-ade and pair-ade: which ADE. */
export const AdeBody = z.strictObject({ ade: z.string().min(1) });
