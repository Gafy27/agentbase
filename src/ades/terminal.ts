// A terminal ADE: an app that runs in the sandbox's terminal, opened from this computer over SSH or the provider's pty (apps/ade). It has
// no desktop half and no service, so its definition is two shell commands: `install` puts it on the sandbox, and `launch` runs it. Its
// folder (src/ades/<name>/) exports one of these, and the registry (src/ades/registry.ts) lists it.

import { z } from "zod";

export const TerminalAde = z.strictObject({
  /** Lowercase letters, digits and dashes. It is the name `apps/ade` opens the ADE by. */
  name: z.string().regex(/^[a-z0-9-]+$/),
  /** The name a window shows. */
  label: z.string().min(1),
  kind: z.literal("terminal"),
  /** Puts the ADE on the sandbox. It runs before every open, so it does nothing when the ADE is already there. */
  install: z.string().min(1),
  /** The shell command that starts the ADE in the terminal. */
  launch: z.string().min(1),
});
export type TerminalAdeDef = z.infer<typeof TerminalAde>;
