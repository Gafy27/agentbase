// The chat on the terminal, in Claude Code's layout (P13.1 D1, D6). The transcript is written above the prompt as it happens, into the
// terminal's own scrollback: a message you send goes up, and the agent's answer comes below it. The prompt sits at the bottom, between two
// rules, with a menu under it. Typing "/" at the start of the box opens the command menu, and a picker (`pick`) lists its rows under the
// box. Both are moved through with the arrow keys and chosen with Enter; Escape closes them, and the menu is gone once a row is chosen.
// Nothing on screen shows a session's or an org's id. The chat's logic is in chat.ts and reaches this through ChatIO.

import { createElement as h, useSyncExternalStore } from "react";
import { Box, Static, Text, render, useInput, useWindowSize, type Key } from "ink";
import type { ChatIO, Command } from "./chat.ts";

/** What Escape and Ctrl-C say during a turn. Neither stops the agent: the message says so and offers to wait or leave (D6). */
const TURN_RUNNING = "the turn is still running: wait for it to finish, or /quit to leave (the session keeps running)";
/** Control characters never go into the prompt. A pasted newline is dropped, so a paste is one line. */
const CONTROL = /[\x00-\x1f\x7f]/g;
/** Clears the screen and the scrollback and puts the cursor at the top, for /clear. */
const CLEAR = "\x1b[2J\x1b[3J\x1b[H";
const PROMPT = "> ";
/** The most rows a menu shows at once. A longer list scrolls to the highlighted row. */
const MENU_ROWS = 10;
/** The width of the command's usage column in the command menu. */
const USAGE_WIDTH = 22;
const COMMAND_HINT = "↑↓ choose · Enter run · Esc close";
const PICK_HINT = "↑↓ choose · Enter select · Esc stay";

/** A picker on screen: its rows, and the one the arrows have reached. */
interface Pick {
  labels: string[];
  index: number;
}

/** What the component draws. Each change replaces the object, so the component re-renders (useSyncExternalStore). */
interface View {
  running: boolean;
  input: string;
  /** The row the command menu highlights. It resets whenever the box changes, so it always names a row the menu shows. */
  slash: number;
  pick?: Pick;
  /** Bumped by /clear, so the transcript is mounted again, empty. */
  generation: number;
}

interface Hooks {
  submit(line: string): void;
  leave(): void;
  /** Ctrl-O: shows every tool result in full, or collapses them again. */
  expand(): void;
}

/** The end of the typed text that fits in `width` columns. The cursor is at the end, so the newest characters are the ones shown. */
export const inputTail = (input: string, width: number): string => (width > 0 ? input.slice(-width) : "");

/** The rows of a list that fit a menu `height` rows high, scrolled so the highlighted row is among them: [start, end). */
export function windowOf(count: number, index: number, height: number): [number, number] {
  if (count <= height) return [0, count];
  const start = Math.min(Math.max(0, index - Math.floor(height / 2)), count - height);
  return [start, start + height];
}

/** The commands the menu offers for the box: those whose name starts with the word after "/", while the box is one word. */
export function slashMatches(input: string, commands: Command[]): Command[] {
  if (!input.startsWith("/") || /\s/.test(input)) return [];
  const word = input.slice(1);
  return commands.filter((c) => c.name.startsWith(word));
}

/**
 * The screen's state, and the rules for the keys (D6). `lines` is the transcript: each element is one line, and the last one is the line
 * being written. The view is replaced on each change, so the component sees a new object only when something changed.
 */
export function createScreen(hooks: Hooks, commands: Command[]) {
  const lines = [""];
  let view: View = { running: false, input: "", slash: 0, generation: 0 };
  let armed = false; // a Ctrl-C with nothing running: a second one leaves
  let settle: ((index: number | undefined) => void) | undefined; // the picker's caller, waiting for its row
  const listeners = new Set<() => void>();
  const update = (patch: Partial<View>) => {
    view = { ...view, ...patch };
    for (const listener of listeners) listener();
  };
  const write = (text: string) => {
    const [first = "", ...rest] = text.split("\n");
    lines[lines.length - 1] += first;
    for (const line of rest) lines.push(line);
    update({});
  };
  /** A line the chat adds itself (an echo, a note about a key). It starts on its own line, as the renderer's events do. */
  const note = (text: string) => {
    if (lines[lines.length - 1] !== "") write("\n");
    write(`${text}\n`);
  };
  /** Changes the box's text, and with it where the command menu's highlight starts again. */
  const setInput = (input: string) => update({ input, slash: 0 });

  /** Closes the picker on screen. Its caller gets `index`, or undefined when the picker was closed without a row chosen. */
  const endPick = (index?: number) => {
    const done = settle;
    settle = undefined;
    update({ pick: undefined });
    done?.(index);
  };

  const pickKey = (input: string, key: Key, pick: Pick) => {
    const count = pick.labels.length;
    if (key.upArrow) return update({ pick: { ...pick, index: (pick.index + count - 1) % count } });
    if (key.downArrow) return update({ pick: { ...pick, index: (pick.index + 1) % count } });
    if (key.return) return endPick(pick.index);
    if (key.escape || (key.ctrl && input === "c")) return endPick();
  };

  const onKey = (input: string, key: Key) => {
    if (key.ctrl && input === "d") return hooks.leave();
    if (key.ctrl && input === "o") return hooks.expand();
    if (view.pick) return pickKey(input, key, view.pick); // while a picker is open, the keys move it and the box is left alone
    const wasArmed = armed;
    armed = false;
    const ctrlC = key.ctrl && input === "c";
    if (ctrlC && wasArmed && !view.running) return hooks.leave();
    if (ctrlC || key.escape) {
      if (view.running) return note(TURN_RUNNING);
      armed = ctrlC;
      return setInput("");
    }
    const menu = slashMatches(view.input, commands);
    if (menu.length > 0 && (key.upArrow || key.downArrow)) {
      const step = key.upArrow ? menu.length - 1 : 1;
      return update({ slash: (view.slash + step) % menu.length });
    }
    if (key.return) {
      const line = view.input;
      const chosen = menu[view.slash]; // a command menu on screen runs the row highlighted, and the menu goes with the line
      setInput("");
      return hooks.submit(chosen ? `/${chosen.name}` : line);
    }
    if (key.backspace || key.delete) return setInput(view.input.slice(0, -1));
    if (input && !key.ctrl && !key.meta) setInput(view.input + input.replace(CONTROL, ""));
  };

  return {
    lines,
    onKey,
    write,
    note,
    clear: () => {
      lines.length = 0;
      lines.push("");
      update({ generation: view.generation + 1 });
    },
    setRunning: (running: boolean) => update({ running }),
    /** Shows the rows and resolves with the index chosen, or undefined when the picker is closed without one. */
    pick: (labels: string[]) => new Promise<number | undefined>((resolve) => {
      if (labels.length === 0) return resolve(undefined);
      settle = resolve;
      update({ pick: { labels, index: 0 } });
    }),
    cancelPick: () => endPick(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => view,
  };
}

type Screen = ReturnType<typeof createScreen>;

/** A menu's rows under the prompt: the highlighted one is marked and coloured, and a hint says what the keys do. */
function Menu({ items, index, hint, height, width }: { items: string[]; index: number; hint: string; height: number; width: number }) {
  const [start, end] = windowOf(items.length, index, height);
  return h(Box, { flexDirection: "column" },
    ...items.slice(start, end).map((item, j) => {
      const i = start + j;
      const current = i === index;
      return h(Text, { key: i, color: current ? "cyan" : undefined, dimColor: !current }, `${current ? "❯ " : "  "}${item}`.slice(0, width - 1));
    }),
    h(Text, { dimColor: true }, hint));
}

/**
 * The transcript, then the prompt between two rules, then the menu if one is open. A finished line is written once, into the scrollback
 * (Static); only the line being written is redrawn. An empty line is one space, so it still takes its row.
 */
function App({ screen, commands }: { screen: Screen; commands: Command[] }) {
  const view = useSyncExternalStore(screen.subscribe, screen.snapshot);
  const { columns, rows } = useWindowSize();
  useInput(screen.onKey);
  const finished = screen.lines.slice(0, -1);
  const writing = screen.lines[screen.lines.length - 1] ?? "";
  const menu = view.pick
    ? { hint: PICK_HINT, index: view.pick.index, items: view.pick.labels }
    : {
      hint: COMMAND_HINT,
      index: view.slash,
      items: slashMatches(view.input, commands).map((c) => `${c.usage.padEnd(USAGE_WIDTH)}${c.summary}`),
    };
  return h(Box, { flexDirection: "column" },
    h(Static<string>, {
      key: view.generation,
      items: finished,
      children: (line, i) => h(Text, { key: i }, line === "" ? " " : line),
    }),
    writing === "" ? null : h(Text, null, writing),
    view.running ? h(Text, { dimColor: true }, "working…") : null,
    h(Box, { flexDirection: "column", borderStyle: "single", borderColor: "gray", borderLeft: false, borderRight: false },
      h(Text, null, PROMPT, inputTail(view.input, columns - PROMPT.length - 1), h(Text, { inverse: true }, " "))),
    menu.items.length > 0
      ? h(Menu, { ...menu, height: Math.max(3, Math.min(MENU_ROWS, rows - 8)), width: columns })
      : null);
}

/**
 * Opens the chat on the terminal and returns it as a ChatIO. Closing it unmounts the view and leaves the last screen in place, so the
 * transcript stays in the scrollback. Ink restores the terminal on a signal or a crash, since it hooks process exit.
 */
export function openTerminal(commands: Command[]): ChatIO {
  let wake: (() => void) | undefined; // the lines loop waiting for a line
  const typed: string[] = [];
  let inputEnded = false;
  let closing: Promise<void> | undefined;
  let expand = () => {}; // what Ctrl-O does, set by the chat

  const end = () => {
    inputEnded = true;
    screen.cancelPick(); // Ctrl-D while a picker is open chooses nothing
    wake?.();
    wake = undefined;
  };

  const screen = createScreen({
    submit(line) {
      typed.push(line);
      wake?.();
      wake = undefined;
    },
    leave: end,
    expand: () => expand(),
  }, commands);

  const instance = render(h(App, { screen, commands }), { exitOnCtrlC: false });

  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      if (inputEnded) return;
      const next = typed.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  }

  return {
    write: (text) => screen.write(text),
    setRunning: (running) => screen.setRunning(running),
    prompt: () => {},
    pick: (labels) => (inputEnded ? Promise.resolve(undefined) : screen.pick(labels)),
    echo: (line) => screen.note(`${PROMPT}${line}`),
    expandHint: "ctrl+o",
    onExpand: (fn) => { expand = fn; },
    lines,
    clear: () => {
      process.stdout.write(CLEAR);
      screen.clear();
    },
    close: () => {
      closing ??= (async () => {
        end();
        instance.unmount();
        await instance.waitUntilExit();
      })();
      return closing;
    },
  };
}
