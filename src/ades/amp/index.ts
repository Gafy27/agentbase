// Amp as a terminal ADE (src/ades/terminal.ts): its installer, and the command that starts it. Amp keeps its PATH under the home directory,
// so both the install and the launch put those entries first.

import { TerminalAde, type TerminalAdeDef } from "../terminal.ts";

const INSTALLER = "https://ampcode.com/install.sh";
const AMP_BIN = 'export PATH="$HOME/.amp/bin:$HOME/.local/bin:$PATH"';

export const amp: TerminalAdeDef = TerminalAde.parse({
  name: "amp",
  label: "Amp",
  kind: "terminal",
  install: `${AMP_BIN}; command -v amp >/dev/null 2>&1 || curl -fsSL ${INSTALLER} | bash`,
  launch: `${AMP_BIN}; amp`,
});
