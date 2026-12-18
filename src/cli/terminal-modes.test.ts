import { test } from "node:test";
import assert from "node:assert/strict";
import { resetTerminal, TERMINAL_RESET } from "./terminal-modes.ts";

/** Plain stand-ins for the two streams, recording what the reset does to each. */
function streams(isTTY: boolean) {
  const log: string[] = [];
  return {
    log,
    stdin: {
      isTTY,
      setRawMode: (mode: boolean) => log.push(`raw:${mode}`),
      pause: () => log.push("pause"),
    },
    stdout: {
      isTTY,
      write: (chunk: string) => log.push(`write:${chunk}`),
    },
  };
}

test("the reset turns off every mode a remote session can leave on this terminal", () => {
  for (const mode of ["?1000l", "?1002l", "?1003l", "?1006l", "?1004l", "?2004l", "?1049l", "?25h"]) {
    assert.ok(TERMINAL_RESET.includes(`\x1b[${mode}`), `missing ${mode}`);
  }
  assert.ok(TERMINAL_RESET.includes("\x1b[<9u"), "the kitty keyboard flags are popped");
});

test("on a terminal the reset returns input to cooked mode, writes the resets, and pauses input", () => {
  const s = streams(true);
  resetTerminal(s);
  assert.deepEqual(s.log, ["raw:false", "pause", `write:${TERMINAL_RESET}`]);
});

test("when the streams are not a terminal, nothing is written and no raw mode is set, but input is still paused", () => {
  const s = streams(false);
  resetTerminal(s);
  assert.deepEqual(s.log, ["pause"]);
});
