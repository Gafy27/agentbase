// The ADEs this module can open on a sandbox. An ADE is data: a command that installs it and a command that starts it. Adding one is one
// entry in ADES. `install` runs before every open, so it must do nothing when the ADE is already there.

import { z } from "zod";

export const Ade = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/),
  /** The name a window shows (the desktop app's ADE list). */
  label: z.string().min(1),
  install: z.string().min(1),
  launch: z.string().min(1),
});
export type Ade = z.infer<typeof Ade>;

const HERDR_INSTALLER = "https://herdr.dev/install.sh";
const AMP_INSTALLER = "https://ampcode.com/install.sh";
const USER_BIN = 'export PATH="$HOME/.local/bin:$PATH"';
const AMP_BIN = 'export PATH="$HOME/.amp/bin:$HOME/.local/bin:$PATH"';

export const ADES: readonly Ade[] = z.array(Ade).parse([
  {
    name: "herdr",
    label: "Herdr",
    install: `${USER_BIN}; command -v herdr >/dev/null 2>&1 || curl -fsSL ${HERDR_INSTALLER} | sh`,
    launch: `${USER_BIN}; herdr`,
  },
  {
    name: "ampcode",
    label: "Ampcode",
    install: `${AMP_BIN}; command -v amp >/dev/null 2>&1 || curl -fsSL ${AMP_INSTALLER} | bash`,
    launch: `${AMP_BIN}; amp`,
  },
]);

/** The ADE with this name. An unknown name lists the ones there are. */
export function adeNamed(name: string): Ade {
  const ade = ADES.find((a) => a.name === name);
  if (!ade) throw new Error(`no ADE named ${name}: the ones there are: ${ADES.map((a) => a.name).join(", ")}`);
  return ade;
}
