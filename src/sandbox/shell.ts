// The one shell quoting helper, and the root wrapper every sandbox provider's root step uses. It is a leaf module: agents, the sandbox adapter
// and the Worker import it, so it imports nothing of theirs.

export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * A command run as root by a sandbox user who is root or has passwordless sudo. A user who is neither gets an error that says so, not
 * the shell's bare "sudo: not found". Only for a provider without execAsRoot (src/sandbox/adapter.ts rootExec).
 */
export const asRoot = (command: string): string =>
  `if [ "$(id -u)" = 0 ]; then sh -c ${quote(command)}; ` +
  `elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then sudo -n sh -c ${quote(command)}; ` +
  `else echo "agentbase: this step needs root, and the sandbox user $(id -un) is not root and has no passwordless sudo" >&2; false; fi`;
