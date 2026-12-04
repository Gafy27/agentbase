import { test } from "node:test";
import assert from "node:assert/strict";
import type { Key } from "ink";
import type { Command } from "./chat.ts";
import { createScreen, inputTail, slashMatches, windowOf } from "./tui.ts";

/** Ink's key record with only the flags a test sets; the rest are undefined, which the screen reads as false. */
const key = (flags: Partial<Key>) => flags as Key;

const COMMANDS: Command[] = [
  { name: "new", usage: "/new [automation]", summary: "start a session" },
  { name: "model", usage: "/model [id]", summary: "pick a model" },
  { name: "resume", usage: "/resume [id|title]", summary: "switch session" },
  { name: "quit", usage: "/quit", summary: "leave the chat" },
];

function screenWith() {
  const hooks = { submitted: [] as string[], left: 0, expanded: 0 };
  const screen = createScreen({
    submit: (line) => { hooks.submitted.push(line); },
    leave: () => { hooks.left += 1; },
    expand: () => { hooks.expanded += 1; },
  }, COMMANDS);
  const type = (text: string) => { for (const ch of text) screen.onKey(ch, key({})); };
  return { screen, hooks, type, text: () => screen.lines.join("\n") };
}

test("Escape during a turn says the turn is still running and does not stop it or clear the box (P13.1 D6)", () => {
  const { screen, type, text } = screenWith();
  screen.setRunning(true);
  screen.write("● Let me check"); // a streamed line still open: the note starts on the next line
  type("half a thought");
  screen.onKey("", key({ escape: true }));
  assert.match(text(), /● Let me check\nthe turn is still running: wait for it to finish, or \/quit to leave/);
  assert.doesNotMatch(text(), /stopped/);
  assert.equal(screen.snapshot().input, "half a thought");
});

test("Ctrl-O expands tool results, even during a turn, and leaves the box alone", () => {
  const { screen, hooks, type } = screenWith();
  screen.setRunning(true);
  type("draft");
  screen.onKey("o", key({ ctrl: true }));
  assert.equal(hooks.expanded, 1);
  assert.equal(screen.snapshot().input, "draft");
});

test("Ctrl-C during a turn gives the same message, and a second Ctrl-C does not leave while it runs", () => {
  const { screen, hooks, text } = screenWith();
  screen.setRunning(true);
  screen.onKey("c", key({ ctrl: true }));
  screen.onKey("c", key({ ctrl: true }));
  assert.match(text(), /the turn is still running/);
  assert.equal(hooks.left, 0);
});

test("with nothing running, the first Ctrl-C clears the box and the second leaves; typing in between starts over (D6)", () => {
  const { screen, hooks, type } = screenWith();
  type("draft");
  screen.onKey("c", key({ ctrl: true }));
  assert.equal(screen.snapshot().input, "", "the first Ctrl-C clears the box");
  assert.equal(hooks.left, 0);

  type("x");
  screen.onKey("c", key({ ctrl: true }));
  assert.equal(hooks.left, 0, "typing reset the count, so this is a first press again");
  screen.onKey("c", key({ ctrl: true }));
  assert.equal(hooks.left, 1, "the second Ctrl-C in a row leaves");
});

test("Ctrl-D leaves at once; Enter sends the typed line and clears the box; Backspace removes the last character (D6)", () => {
  const { screen, hooks, type } = screenWith();
  type("hello\x07");
  assert.equal(screen.snapshot().input, "hello", "control characters never go into the box");
  screen.onKey("", key({ backspace: true }));
  assert.equal(screen.snapshot().input, "hell");
  screen.onKey("\r", key({ return: true }));
  assert.deepEqual(hooks.submitted, ["hell"]);
  assert.equal(screen.snapshot().input, "");

  screen.onKey("d", key({ ctrl: true }));
  assert.equal(hooks.left, 1);
});

test("/clear empties the transcript and bumps the generation, so the view mounts it again empty", () => {
  const { screen, text } = screenWith();
  screen.write("● an answer\n");
  screen.clear();
  assert.equal(text(), "", "nothing is left in the transcript");
  assert.equal(screen.snapshot().generation, 1);
});

test("the prompt shows the end of what is typed, so the cursor stays in view", () => {
  assert.equal(inputTail("hello", 10), "hello");
  assert.equal(inputTail("hello world", 5), "world");
  assert.equal(inputTail("hello", 0), "", "no room, no text (not the whole input)");
});

test("/ at the start of the box opens the command menu and writes nothing to the transcript (D6)", () => {
  const { screen, type, text } = screenWith();
  type("/");
  assert.equal(text(), "", "the transcript is untouched: the menu is drawn under the box, not into the scrollback");
  assert.deepEqual(slashMatches(screen.snapshot().input, COMMANDS).map((c) => c.name), ["new", "model", "resume", "quit"]);
  type("m");
  assert.deepEqual(slashMatches(screen.snapshot().input, COMMANDS).map((c) => c.name), ["model"], "the word after the slash filters the menu");
});

test("the arrows move the command menu's highlight; Enter runs the highlighted command, and the box and menu are cleared", () => {
  const { screen, type, hooks } = screenWith();
  type("/");
  screen.onKey("", key({ downArrow: true }));
  assert.equal(screen.snapshot().slash, 1);
  screen.onKey("", key({ upArrow: true }));
  screen.onKey("", key({ upArrow: true }));
  assert.equal(screen.snapshot().slash, 3, "up from the first row wraps to the last");
  screen.onKey("", key({ upArrow: true }));
  screen.onKey("", key({ downArrow: true }));
  screen.onKey("\r", key({ return: true }));
  assert.deepEqual(hooks.submitted, ["/quit"], "the highlighted command is the line sent");
  assert.equal(screen.snapshot().input, "");
  assert.deepEqual(slashMatches(screen.snapshot().input, COMMANDS), [], "the menu is gone");
});

test("Escape closes the command menu by clearing the box; a space after the name closes it, so Enter sends the whole line", () => {
  const { screen, type, hooks } = screenWith();
  type("/");
  screen.onKey("", key({ escape: true }));
  assert.equal(screen.snapshot().input, "");
  type("/resume abc");
  assert.deepEqual(slashMatches(screen.snapshot().input, COMMANDS), [], "a word and a space: no menu");
  screen.onKey("\r", key({ return: true }));
  assert.deepEqual(hooks.submitted, ["/resume abc"]);
});

test("a picker shows its rows; the arrows choose one, Enter returns its index, and the picker is gone (P13.1 pickers)", async () => {
  const { screen, type } = screenWith();
  const chosen = screen.pick(["new session", "first", "second"]);
  assert.equal(screen.snapshot().pick?.index, 0, "the first row is highlighted");
  type("typed");
  assert.equal(screen.snapshot().input, "", "the box is left alone while a picker is open");
  screen.onKey("", key({ downArrow: true }));
  screen.onKey("", key({ downArrow: true }));
  assert.equal(screen.snapshot().pick?.index, 2);
  screen.onKey("", key({ downArrow: true }));
  assert.equal(screen.snapshot().pick?.index, 0, "down from the last row wraps to the first");
  screen.onKey("", key({ downArrow: true }));
  screen.onKey("\r", key({ return: true }));
  assert.equal(await chosen, 1);
  assert.equal(screen.snapshot().pick, undefined, "the rows are gone once one is chosen");
});

test("Escape or Ctrl-C closes a picker without a choice, and cancelPick (Ctrl-D while it is open) chooses nothing", async () => {
  const { screen } = screenWith();
  const escaped = screen.pick(["a", "b"]);
  screen.onKey("", key({ escape: true }));
  assert.equal(await escaped, undefined);
  assert.equal(screen.snapshot().pick, undefined);

  const interrupted = screen.pick(["a", "b"]);
  screen.onKey("c", key({ ctrl: true }));
  assert.equal(await interrupted, undefined);

  const closed = screen.pick(["a", "b"]);
  screen.cancelPick();
  assert.equal(await closed, undefined);
});

test("a picker with no rows chooses nothing, without opening", async () => {
  const { screen } = screenWith();
  assert.equal(await screen.pick([]), undefined);
  assert.equal(screen.snapshot().pick, undefined);
});

test("a long menu scrolls so the highlighted row stays in view", () => {
  assert.deepEqual(windowOf(3, 2, 10), [0, 3], "a short list is shown whole");
  assert.deepEqual(windowOf(20, 0, 5), [0, 5]);
  assert.deepEqual(windowOf(20, 10, 5), [8, 13], "the highlighted row is in the middle when it can be");
  assert.deepEqual(windowOf(20, 19, 5), [15, 20], "at the end the window stops at the last row");
});
