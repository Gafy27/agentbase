// Herdr as a terminal ADE (src/ades/terminal.ts): its installer, and the command that starts it.

import { TerminalAde, type TerminalAdeDef } from "../terminal.ts";

const INSTALLER = "https://herdr.dev/install.sh";
const USER_BIN = 'export PATH="$HOME/.local/bin:$PATH"';

export const herdr: TerminalAdeDef = TerminalAde.parse({
  name: "herdr",
  label: "Herdr",
  kind: "terminal",
  install: `${USER_BIN}; command -v herdr >/dev/null 2>&1 || curl -fsSL ${INSTALLER} | sh`,
  launch: `${USER_BIN}; herdr`,
});
