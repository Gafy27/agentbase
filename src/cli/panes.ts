// Claude Code in a sandbox, in panes on this terminal. `npm run panes -- <provider> <sandbox-id>` opens a pane running `claude` in
// the sandbox. Each pane is a terminal the provider runs (openPty); its output is drawn here by a headless emulator (pane-screen.ts),
// and the keys go to the focused pane. Keys: ctrl-b, then n or p to move between panes, c for a new one, x to close the focused
// pane and q to quit. Quitting closes the terminals the panes use; the sandbox keeps running.

import { fileURLToPath } from "node:url";
import { z } from "zod";
import { describeError } from "./config.ts";
import { Screen } from "./pane-screen.ts";
import { Config, type Driver } from "../sandbox/adapter.ts";
import { driverFor } from "../sandbox/index.ts";
import { KeyedProvider } from "../sandbox/record.ts";
import { loadRecipe } from "../sandbox/provision.ts";
import type { OpenPty, PtyHandle } from "../sandbox/pty.ts";

const PREFIX = 0x02; // ctrl-b
const FRAME_MS = 16;
/** A pane narrower or shorter than this is too small to read, so it is not opened. */
const MIN_PANE_WIDTH = 20;
const MIN_BODY_ROWS = 4;
/** What a new pane types into its shell. The image installs `claude`, so this starts Claude Code. */
const START = "claude\r";
const HINT = "ctrl-b n/p switch · c new · x close · q quit";
const ENTER = "\x1b[?1049h\x1b[?25l";
const LEAVE = "\x1b[?25h\x1b[?1049l";
const RESET = "\x1b[0m";
const INVERSE = "\x1b[7m";
const DIM = "\x1b[2m";

const Args = z.tuple([KeyedProvider, z.string().min(1)]);

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where each pane's header row and body go on a `cols` by `rows` screen: panes side by side, one column apart, and the last row
 * left for the hint line. Widths differ by at most one column. */
export function paneRects(count: number, cols: number, rows: number): { header: Rect; body: Rect }[] {
  const height = Math.max(0, rows - 1);
  const avail = cols - Math.max(0, count - 1);
  const base = Math.floor(avail / count);
  const extra = avail % count;
  let x = 0;
  return Array.from({ length: count }, (_, i) => {
    const width = base + (i < extra ? 1 : 0);
    const rect = {
      header: { x, y: 0, width, height: Math.min(1, height) },
      body: { x, y: 1, width, height: Math.max(0, height - 1) },
    };
    x += width + 1;
    return rect;
  });
}

const fits = (count: number, cols: number, rows: number): boolean =>
  paneRects(count, cols, rows).every(({ body }) => body.width >= MIN_PANE_WIDTH && body.height >= MIN_BODY_ROWS);

export type Key = "next" | "previous" | "new" | "close" | "quit";
const KEYS = new Map<string, Key>([
  ["n", "next"],
  ["p", "previous"],
  ["c", "new"],
  ["x", "close"],
  ["q", "quit"],
]);

export type Input = { kind: "bytes"; data: Uint8Array } | { kind: "key"; key: Key };

/** Splits one chunk of keyboard input into bytes for the focused pane and prefix commands. `armed` says the prefix was the last
 * byte of the previous chunk. A ctrl-b followed by ctrl-b sends one ctrl-b; any other key after it is dropped. */
export function parseInput(chunk: Uint8Array, armed: boolean): { inputs: Input[]; armed: boolean } {
  const inputs: Input[] = [];
  let pending: number[] = [];
  const forward = () => {
    if (pending.length > 0) inputs.push({ kind: "bytes", data: Uint8Array.from(pending) });
    pending = [];
  };
  for (const byte of chunk) {
    if (armed) {
      armed = false;
      const key = KEYS.get(String.fromCharCode(byte));
      if (key) {
        forward();
        inputs.push({ kind: "key", key });
      } else if (byte === PREFIX) pending.push(PREFIX);
    } else if (byte === PREFIX) armed = true;
    else pending.push(byte);
  }
  forward();
  return { inputs, armed };
}

interface Pane {
  screen: Screen;
  pty?: PtyHandle;
  /** Set once the pane is removed: its output is no longer drawn. */
  gone: boolean;
}

const note = (err: unknown) => describeError(err);

export class Panes {
  readonly #openPty: OpenPty;
  readonly #sandboxId: string;
  readonly #encoder = new TextEncoder();
  #panes: Pane[] = [];
  #focus = 0;
  #armed = false;
  #status = "";
  #timer: NodeJS.Timeout | undefined;
  #queue: Promise<void> = Promise.resolve();
  #finish: () => void = () => {};

  constructor(openPty: OpenPty, sandboxId: string) {
    this.#openPty = openPty;
    this.#sandboxId = sandboxId;
  }

  #size(): { cols: number; rows: number } {
    return { cols: process.stdout.columns, rows: process.stdout.rows };
  }

  /** Starts a pane. Its room is worked out with the panes already open, which shrink to make it. */
  async open(): Promise<void> {
    const { cols, rows } = this.#size();
    const count = this.#panes.length + 1;
    const rects = paneRects(count, cols, rows);
    if (!fits(count, cols, rows)) {
      this.#status = "no room for another pane";
      return;
    }
    const { width, height } = rects[count - 1].body;
    const pane: Pane = { screen: new Screen(width, height), gone: false };
    this.#panes.push(pane);
    this.#focus = this.#panes.length - 1;
    this.relayout();
    try {
      pane.pty = await this.#openPty(this.#sandboxId, { cols: width, rows: height }, (chunk) => {
        if (!pane.gone) void pane.screen.write(chunk).then(() => this.#schedule());
      });
    } catch (err) {
      this.#remove(pane);
      this.#status = note(err);
      return;
    }
    pane.screen.onReply((reply) => void pane.pty?.write(this.#encoder.encode(reply)).catch((err) => (this.#status = note(err))));
    this.relayout();
    void pane.pty.write(this.#encoder.encode(START)).catch((err) => (this.#status = note(err)));
    void pane.pty.exited.then(() => this.#remove(pane));
  }

  /** Sizes every pane's screen and terminal to its place on the current screen. */
  relayout(): void {
    const { cols, rows } = this.#size();
    const rects = paneRects(this.#panes.length, cols, rows);
    this.#panes.forEach((pane, i) => {
      const { width, height } = rects[i].body;
      pane.screen.resize(width, height);
      pane.pty?.resize({ cols: width, rows: height }).catch((err) => (this.#status = note(err)));
    });
    this.#schedule();
  }

  #remove(pane: Pane): void {
    const index = this.#panes.indexOf(pane);
    if (index < 0) return;
    this.#panes.splice(index, 1);
    if (index < this.#focus) this.#focus--;
    this.#focus = Math.max(0, Math.min(this.#focus, this.#panes.length - 1));
    pane.gone = true;
    pane.screen.dispose();
    this.relayout();
  }

  #schedule(): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#draw();
    }, FRAME_MS);
  }

  /** Draws the whole screen in one write: each row is placed by its own cursor move, so no row can wrap into the next. */
  #draw(): void {
    const { cols, rows } = this.#size();
    const rects = paneRects(this.#panes.length, cols, rows);
    let frame = "";
    for (let y = 0; y < rows - 1; y++) {
      let line = "";
      this.#panes.forEach((pane, i) => {
        if (i > 0) line += `${DIM}│${RESET}`;
        const { header, body } = rects[i];
        if (y === 0) {
          const text = `${i + 1} claude`.slice(0, header.width).padEnd(header.width);
          line += `${i === this.#focus ? INVERSE : DIM}${text}${RESET}`;
        } else {
          line += pane.screen.row(y - 1, body.width);
        }
      });
      frame += `\x1b[${y + 1};1H${this.#panes.length ? line : " ".repeat(cols)}${RESET}`;
    }
    const hint = (this.#status || HINT).slice(0, cols).padEnd(cols);
    frame += `\x1b[${rows};1H${DIM}${hint}${RESET}`;
    const focused = this.#panes[this.#focus];
    if (focused?.pty) {
      const { body } = rects[this.#focus];
      const { x, y } = focused.screen.cursor;
      frame += `\x1b[${body.y + y + 1};${body.x + x + 1}H\x1b[?25h`;
    } else {
      frame += "\x1b[?25l";
    }
    process.stdout.write(frame);
  }

  /** Input is handled one chunk at a time, so a key pressed while a pane is opening waits for it. */
  input(chunk: Uint8Array): void {
    this.#queue = this.#queue.then(() => this.#handle(chunk));
  }

  async #handle(chunk: Uint8Array): Promise<void> {
    this.#status = "";
    const parsed = parseInput(chunk, this.#armed);
    this.#armed = parsed.armed;
    for (const input of parsed.inputs) {
      if (input.kind === "bytes") {
        this.#panes[this.#focus]?.pty?.write(input.data).catch((err) => (this.#status = note(err)));
      } else {
        await this.#key(input.key);
      }
    }
    this.#schedule();
  }

  async #key(key: Key): Promise<void> {
    const count = this.#panes.length;
    if (key === "next" && count > 0) this.#focus = (this.#focus + 1) % count;
    if (key === "previous" && count > 0) this.#focus = (this.#focus + count - 1) % count;
    if (key === "new") await this.open();
    if (key === "close") {
      const pane = this.#panes[this.#focus];
      if (pane) await this.#close(pane);
    }
    if (key === "quit") {
      for (const pane of [...this.#panes]) await this.#close(pane);
      this.#finish();
    }
  }

  async #close(pane: Pane): Promise<void> {
    this.#remove(pane);
    await pane.pty?.close().catch((err) => (this.#status = note(err)));
  }

  /** Takes the terminal over and runs until the user quits. */
  async run(): Promise<void> {
    const done = new Promise<void>((resolve) => {
      this.#finish = resolve;
    });
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", (chunk: Buffer) => this.input(chunk));
    process.stdout.on("resize", () => this.relayout());
    process.stdout.write(ENTER);
    try {
      await this.open();
      await done;
    } finally {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write(LEAVE);
    }
  }
}

export async function main(args: string[]): Promise<void> {
  const parsed = Args.safeParse(args);
  if (!parsed.success) throw new Error("usage: npm run panes -- <provider> <sandbox-id>");
  const [provider, sandboxId] = parsed.data;
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("panes needs an interactive terminal");
  const apiKey = process.env[`${provider.toUpperCase()}_API_KEY`];
  if (!apiKey) throw new Error(`set ${provider.toUpperCase()}_API_KEY to open panes on ${provider}`);
  const driver: Driver = driverFor(provider, Config.parse(process.env), apiKey, loadRecipe().image);
  if (!driver.openPty) throw new Error(`${provider} has no terminal support yet`);
  await driver.resume(sandboxId);
  await new Panes(driver.openPty, sandboxId).run();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(describeError(err));
    process.exitCode = 1;
  });
}
