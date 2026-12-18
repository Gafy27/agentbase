// Puts this computer's terminal back the way it was before an attach. The remote program (the agent, the tmux session it runs in, and that
// session's TUI) turns on modes the local terminal keeps: mouse reporting, bracketed paste, focus events, the kitty keyboard protocol and the
// alternate screen. When the sandbox stops, nothing switches them off. The terminal then sends mouse bytes into the shell, and Ctrl-C arrives
// as an escape sequence instead of an interrupt. Every end of an attach writes these resets and returns input to the normal mode.

/** The resets, in order. The first is ST: it ends an escape sequence that a dropped connection cut short, and it does nothing when none is open. */
export const TERMINAL_RESET = [
  "\x1b\\",
  "\x1b[?1000l", // mouse: button events
  "\x1b[?1002l", // mouse: drag events
  "\x1b[?1003l", // mouse: all motion
  "\x1b[?1005l", // mouse: UTF-8 encoding
  "\x1b[?1006l", // mouse: SGR encoding
  "\x1b[?1015l", // mouse: urxvt encoding
  "\x1b[?1004l", // focus events
  "\x1b[?2004l", // bracketed paste
  "\x1b[<9u", // kitty keyboard protocol: pop the flags it pushed (up to nine levels)
  "\x1b[?1049l", // leave the alternate screen
  "\x1b[0m", // character attributes
  "\x1b[?25h", // show the cursor
].join("");

/** The two streams a terminal uses. Only what the reset needs, so a test can pass plain objects. */
export interface TerminalStreams {
  stdin: { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown; pause: () => unknown };
  stdout: { isTTY?: boolean; write: (chunk: string) => unknown };
}

/**
 * Returns input to the normal (cooked) mode, writes the resets when the output is a terminal, and pauses input so that it no longer holds
 * the process open. Call it whenever a remote session ends or drops, and before the process exits.
 */
export function resetTerminal({ stdin, stdout }: TerminalStreams): void {
  if (stdin.isTTY) stdin.setRawMode?.(false);
  stdin.pause();
  if (stdout.isTTY) stdout.write(TERMINAL_RESET);
}
