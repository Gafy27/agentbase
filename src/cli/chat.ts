// `chat` (P4.1 D2, D3; P13.1 D1, D3, D4, D8). A line typed is a message to the session on screen; a line that starts with "/" is a
// command. The session is switched from inside the chat, and the one left keeps running. Events print as they arrive. A dropped
// connection is retried from the last event id, so nothing is lost or repeated (G2). Ctrl-C or Ctrl-D leaves and keeps the session.
//
// The logic is in `runChat`, which talks only to a `ChatIO`. The line reader below is one ChatIO; the terminal view (tui.ts) is the other.

import { randomUUID } from "node:crypto";
import * as readline from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { BotView, Event, ModelView, SessionStatusPayload } from "../storage/entities.ts";
import { ApiError, MessageRef, SessionRef, api, send, sse } from "./api.ts";
import { CliError, describeError, settings } from "./config.ts";
import { DEFAULT_WIDTH, renderer, styled, type RenderOptions } from "./render.ts";
import { describe, listSessions, resolveSession } from "./sessions.ts";

/** P1.3 D3: a session in either state never runs another turn (L2), so its stream ends. */
const ENDED: readonly string[] = ["stopped", "failed"];
const Id = z.uuid();
const ChatFlag = z.enum(["--full", "-c", "--continue", "-r", "--resume", "--plain"]);

/** Where the chat begins (P13.1 D3). */
export type Start =
  | { kind: "home" }
  | { kind: "new" }
  | { kind: "bot"; bot: string }
  | { kind: "session"; id: string }
  | { kind: "continue" }
  | { kind: "resume"; ref?: string };

/** What a chat's new sessions get (P14.1 D9): a named sandbox and a model, both optional. */
export interface ChatOptions { full: boolean; sandbox?: string; model?: string }

/** Removes the `--flag value` pairs of the flags named. A flag with no value is refused. */
function takeValues(args: string[], flags: string[]): { values: Record<string, string>; rest: string[] } {
  const values: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!flags.includes(arg)) {
      rest.push(arg);
      continue;
    }
    const value = args[++i];
    if (value === undefined || value.startsWith("-")) throw new CliError(`${arg} needs a value`);
    values[arg] = value;
  }
  return { values, rest };
}

/**
 * The `chat` arguments: a target (a bot or a session id), `-c` for the latest of the person's own, `-r [id or title]`, `--full`,
 * `--plain`, `--sandbox <id>` and `--model <id>`.
 */
export function parseChat(args: string[]): { start: Start } & ChatOptions {
  const { values, rest } = takeValues(args, ["--sandbox", "--model"]);
  const unknown = rest.find((a) => a.startsWith("-") && !ChatFlag.safeParse(a).success);
  if (unknown) throw new CliError(`unknown option ${unknown}: chat takes --full, --plain, -c, -r, --sandbox and --model`);
  const options = { full: rest.includes("--full"), sandbox: values["--sandbox"], model: values["--model"] };
  if (rest.some((a) => a === "-c" || a === "--continue")) return { ...options, start: { kind: "continue" } };
  const flag = rest.findIndex((a) => a === "-r" || a === "--resume");
  if (flag !== -1) {
    const ref = rest[flag + 1];
    return { ...options, start: { kind: "resume", ref: ref !== undefined && !ref.startsWith("-") ? ref : undefined } };
  }
  const target = rest.find((a) => !a.startsWith("-"));
  if (target === undefined) return { ...options, start: { kind: "home" } };
  return { ...options, start: Id.safeParse(target).success ? { kind: "session", id: target } : { kind: "bot", bot: target } };
}

/** A command of the chat. `name` is the word after the slash; `usage` and `summary` are what /help and the command menu show. */
export interface Command {
  name: string;
  usage: string;
  summary: string;
}

/** The chat's commands (P13.1 D6): /help lists them, and typing "/" opens a menu of them. */
export const COMMANDS: Command[] = [
  { name: "new", usage: "/new [bot]", summary: "start a session, or with a bot, chat with it; the next line you type is its first message" },
  { name: "model", usage: "/model [id]", summary: "show this session's model, or pick or set another (the next message uses it)" },
  { name: "resume", usage: "/resume [id|title]", summary: "switch to a session, or pick one (also /continue, /sessions)" },
  { name: "stop", usage: "/stop", summary: "stop this session" },
  { name: "reset", usage: "/reset", summary: "clear this session's context window; the chat history stays, and the next message starts from memory" },
  { name: "status", usage: "/status", summary: "show the session's status, its model and the API address" },
  { name: "full", usage: "/full", summary: "show every tool result in full, or collapse them (also Ctrl-O)" },
  { name: "clear", usage: "/clear", summary: "clear the screen; the events stay on the server" },
  { name: "help", usage: "/help", summary: "this list" },
  { name: "quit", usage: "/quit", summary: "leave the chat (also /exit)" },
];

const HELP = `keys: Enter sends. Ctrl-O expands or collapses tool results. Ctrl-C or Ctrl-D leaves the chat, and the session keeps running.
commands:
${COMMANDS.map((c) => `  ${c.usage.padEnd(22)}${c.summary}`).join("\n")}`;

/**
 * What the chat reads and writes (P13.1 D1). The line reader and the terminal view both implement it, so the chat's logic is the same
 * in each.
 */
export interface ChatIO {
  write(text: string): void;
  /** Says whether a turn of the session on screen is running (D6). The line reader shows nothing for it. */
  setRunning(running: boolean): void;
  /** Shows the prompt again. The terminal view keeps its prompt visible, so it does nothing there. */
  prompt(): void;
  /** Lists the rows and resolves with the index of the row chosen, or undefined when none is (a picker, P13.1 pickers). */
  pick(labels: string[]): Promise<number | undefined>;
  /** Shows a line the person typed. The line reader does not: the terminal already shows what was typed. */
  echo(line: string): void;
  /** How the person expands tool results, as a collapsed result says it: a key in the terminal view, /full on a line. */
  expandHint: string;
  /** Sets what the expand key does. The line reader has no keys, so /full alone does it there. */
  onExpand(fn: () => void): void;
  /** The lines typed, in order, until the input closes. */
  lines(): AsyncIterable<string>;
  clear(): void;
  /** Stops reading and restores the terminal. Safe to call more than once. */
  close(): Promise<void>;
}

/** The line reader: the chat on a plain line, for a pipe or `--plain` (P4.1 D2). Ctrl-C leaves the chat (Q17, option A). */
function lineReader(color: boolean): ChatIO {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: styled(color)("prompt", "> ") });
  rl.on("SIGINT", () => rl.close());
  let closed = false;
  rl.once("close", () => { closed = true; });
  const ask = (question: string) => rl.question(question).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ERR_USE_AFTER_CLOSE") return "";
    throw err;
  });
  return {
    write: (text) => void process.stdout.write(text),
    setRunning: () => {},
    // rl.prompt() throws once the reader has closed, as it does when stdin ends or Ctrl-D is pressed
    prompt: () => { if (!closed) rl.prompt(); },
    // A pipe has no arrow keys, so the rows are numbered and the number is typed. Enter, or a closed input, chooses nothing.
    pick: async (labels) => {
      labels.forEach((label, i) => process.stdout.write(`  ${i + 1}. ${label}\n`));
      const answer = await ask("pick a number, or Enter to stay: ");
      const picked = z.coerce.number().int().min(1).max(labels.length).safeParse(answer.trim());
      return picked.success ? picked.data - 1 : undefined;
    },
    echo: () => {},
    expandHint: "/full",
    onExpand: () => {},
    lines: () => rl,
    clear: () => { if (process.stdout.isTTY) console.clear(); },
    close: async () => { if (!closed) rl.close(); },
  };
}

/** A session on screen: its follow loop, which `stop` ends without ending the session, and the events shown, to redraw them. */
interface Watch {
  id: string;
  events: Event[];
  show: (e: Event) => string;
  status?: string;
  ended: boolean;
  stop: AbortController;
  done: Promise<void>;
}

/** Retries wait longer each time, up to a cap, so a flaky network is not hammered. */
const backoff = (failures: number) => Math.min(250 * 2 ** failures, 8000);

/** `start` is where the chat begins. The terminal view is used on a terminal unless `plain` is set (P13.1 D1). Color follows NO_COLOR. */
export async function chat(start: Start, options: ChatOptions & { plain: boolean }): Promise<void> {
  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const onTerminal = !options.plain && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const io = onTerminal ? (await import("./tui.ts")).openTerminal(COMMANDS) : lineReader(color);
  await runChat(io, start, { ...options, color });
}

/** The chat's logic, through `io`. `full` shows every line of a tool result; off, each result is one line (P11.1 D3). */
export async function runChat(io: ChatIO, start: Start, options: ChatOptions & { color: boolean }): Promise<void> {
  const view: RenderOptions = {
    full: options.full,
    expand: io.expandHint,
    color: options.color,
    sent: [],
    get width() { return process.stdout.columns ?? DEFAULT_WIDTH; }, // read at each event, so a resize takes effect
  };
  const prompt = () => io.prompt();
  let on: Watch | undefined; // the session on screen
  let pendingNew: { bot?: string } | undefined; // set by /new: the next line is the first message of a new session

  /** The view shows whether the session on screen is running: Escape and Ctrl-C then say so (D6). */
  const showRunning = () => io.setRunning(on?.status === "running");

  const release = async () => {
    if (!on) return;
    on.stop.abort();
    await on.done;
  };

  /** Shows a session from its first event: the history replays, then new events follow. The session it replaces keeps running. */
  const open = async (id: string) => {
    await release();
    pendingNew = undefined;
    const stop = new AbortController();
    const watch: Watch = { id, events: [], show: renderer(view), ended: false, stop, done: Promise.resolve() };
    const onEvent = (e: Event): boolean => {
      if (e.kind !== "session_status") {
        watch.events.push(e);
        io.write(watch.show(e));
        return false;
      }
      const { status, reason } = SessionStatusPayload.parse(e.payload);
      watch.status = status;
      if (on === watch) showRunning();
      if (reason) io.write(`${reason}\n`); // e.g. building the base image (P6.1)
      if (status === "idle") prompt();
      if (!ENDED.includes(status)) return false;
      io.write(`session ${status}\n`);
      return true;
    };
    watch.done = follow(id, stop.signal, (e) => {
      if (stop.signal.aborted) return true; // an event that arrives after the switch is not shown
      watch.ended = onEvent(e);
      if (watch.ended) io.write("use /new to start a session, or /resume to switch to one\n");
      return watch.ended;
    }).catch((err: unknown) => {
      if (!stop.signal.aborted) io.write(`! ${describeError(err)}\n`);
    });
    on = watch;
    showRunning();
  };

  /**
   * Flips `full` and draws the session's events again from a clean screen, so results already shown expand or collapse too.
   * The lines awaiting their echo are set aside meanwhile: an old echo of the same text must not take their place.
   */
  const toggleFull = () => {
    view.full = !view.full;
    io.clear();
    io.write(`tool results ${view.full ? "expanded" : "collapsed"} (${io.expandHint} to toggle)\n`);
    if (on) {
      const pending = view.sent;
      view.sent = [];
      on.show = renderer(view);
      for (const e of on.events) io.write(on.show(e));
      view.sent = pending;
    }
  };
  io.onExpand(toggleFull);

  /** A session on the chat's sandbox and model, with the bot the person named, if any (P14.1 D9, P17.1 D4). */
  const startSession = async (bot: string | undefined, message: string) => {
    view.sent.push(message);
    try {
      const sandbox = options.sandbox === undefined ? undefined : { id: options.sandbox };
      const body = { bot, sandbox, model: options.model, message, idempotency_key: randomUUID() };
      const session = await api("POST", "/sessions", SessionRef, { body });
      await open(session.id);
    } catch (err) {
      view.sent.splice(view.sent.lastIndexOf(message), 1);
      throw err;
    }
  };

  const say = async (id: string, text: string) => {
    view.sent.push(text);
    try {
      await api("POST", `/sessions/${id}/messages`, MessageRef, { body: { message: text, idempotency_key: randomUUID() } });
    } catch (err) {
      view.sent.splice(view.sent.lastIndexOf(text), 1);
      throw err;
    }
  };

  /** A new session: the next line typed is its first message (P1.3 D1). Its bot is optional (P17.1 D4). */
  const armNew = async (bot?: string) => {
    pendingNew = { bot };
    io.write(`type the first message for a new session${bot ? ` on ${bot}` : ""}\n`);
  };

  /** A bot's chat is its one session: opened when it exists, else the first message makes it (P17.1 D4). */
  const openBot = async (name: string) => {
    const bot = (await api("GET", "/bots", z.array(BotView))).find((b) => b.name === name);
    if (!bot) throw new CliError(`no bot named ${name}: bot list shows yours`);
    return bot.session_id ? open(bot.session_id) : armNew(name);
  };

  /** The person's sessions and the org's, newest first, with "new session" as the first row (P13.1 D4). */
  const picker = async () => {
    const rows = await listSessions();
    const i = await io.pick(["new session", ...rows.map(describe)]);
    if (i === undefined) return;
    if (i === 0) return armNew();
    const row = rows[i - 1];
    if (row) await open(row.id);
  };

  const continueLatest = async () => {
    const [latest] = await listSessions({ mine: true, limit: 1 });
    if (latest) return open(latest.id);
    io.write("no session of yours yet, so this starts one\n");
    return armNew();
  };

  const begin = (s: Start) => {
    switch (s.kind) {
      case "home": return picker();
      case "new": return armNew();
      case "bot": return openBot(s.bot);
      case "session": return open(s.id);
      case "continue": return continueLatest();
      case "resume": return s.ref === undefined ? picker() : resolveSession(s.ref).then((id) => open(id));
    }
  };

  const commands = new Map<string, (arg: string) => Promise<void>>([
    ["help", async () => void io.write(`${HELP}\n`)],
    ["new", (arg) => armNew(arg || undefined)],
    ["model", async (arg) => {
      if (!on) throw new CliError("no session in this chat: /new or /resume first");
      if (arg) {
        await api("PATCH", `/sessions/${on.id}`, SessionRef, { body: { model: arg } }); // the stream reports the change
        return;
      }
      const current = await api("GET", `/sessions/${on.id}`, SessionRef);
      const models = await api("GET", "/models", z.array(ModelView));
      io.write(`model ${current.model}\n`);
      const i = await io.pick(models.map((m) => `${m.id}  ${m.harness}${m.default ? "  (default)" : ""}`));
      if (i !== undefined) await api("PATCH", `/sessions/${on.id}`, SessionRef, { body: { model: models[i]?.id } });
    }],
    ["resume", async (arg) => (arg ? open(await resolveSession(arg)) : picker())],
    ["continue", async (arg) => (arg ? open(await resolveSession(arg)) : picker())],
    ["sessions", () => picker()],
    ["stop", async () => {
      if (!on) throw new CliError("no session in this chat: /new or /resume first");
      await api("POST", `/sessions/${on.id}/stop`, SessionRef); // the stream reports the stop
    }],
    ["reset", async () => {
      if (!on) throw new CliError("no session in this chat: /new or /resume first");
      await api("POST", `/sessions/${on.id}/rotate`, SessionRef); // P17.3 D2: a running turn finishes first
    }],
    ["status", async () => {
      if (!on) return void io.write("no session in this chat yet\n");
      const s = await api("GET", `/sessions/${on.id}`, SessionRef);
      io.write(`status ${s.status}\nmodel ${s.model}\naddress ${settings().url}\n`);
    }],
    ["full", async () => toggleFull()],
    ["clear", async () => io.clear()],
    ["quit", () => io.close()],
    ["exit", () => io.close()],
  ]);

  const handle = async (line: string) => {
    const text = line.trim();
    if (!text) return prompt(); // an empty line sends nothing
    io.echo(text);
    if (text.startsWith("/")) {
      const [word = "", ...args] = text.slice(1).split(/\s+/);
      const command = commands.get(word);
      if (!command) throw new CliError(`unknown command /${word}: /help lists them`);
      return command(args.join(" "));
    }
    if (pendingNew) {
      const { bot } = pendingNew;
      pendingNew = undefined;
      return startSession(bot, text);
    }
    if (!on) {
      io.write("no session yet: /new starts one, /resume picks one\n");
      return prompt();
    }
    return say(on.id, text);
  };

  /** A refused request or a bad command is printed and the chat goes on (P4.1 D2). Anything else is a fault and stops the chat. */
  const guard = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof CliError || err instanceof z.ZodError)) throw err;
      io.write(`! ${describeError(err)}\n`);
      prompt();
    }
  };

  try {
    await guard(() => begin(start));
    prompt();
    for await (const line of io.lines()) await guard(() => handle(line));
  } finally {
    await release();
    await io.close();
  }
  if (on && !on.ended) process.stdout.write("\nleft the chat; the session keeps running. claude -c comes back to the latest one.\n");
}

/**
 * Reads the session's events from the last id seen, until `onEvent` returns true or the caller aborts. A refused request
 * (a missing session, a bad key) is final; a dropped connection is retried after a wait (D3).
 */
export async function follow(id: string, signal: AbortSignal, onEvent: (e: Event) => boolean): Promise<void> {
  let after = 0;
  let failures = 0;
  while (!signal.aborted) {
    try {
      const res = await send("GET", `/sessions/${id}/events`, { headers: { "last-event-id": String(after) }, signal });
      if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => null));
      failures = 0;
      for await (const data of sse(res.body!)) {
        const event = Event.parse(JSON.parse(data));
        after = event.seq;
        if (onEvent(event)) return;
      }
    } catch (err) {
      if (signal.aborted) return;
      if (err instanceof ApiError || err instanceof z.ZodError) throw err;
      // any other failure is a dropped connection: fall through and retry from `after`
    }
    await sleep(backoff(failures++), undefined, { signal }).catch(() => {}); // an abort during the wait ends the loop
  }
}
