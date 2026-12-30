// `agentbase <agent> <machine> --headless --prompt <text>`: one turn of the agent on a machine, with no terminal UI. The session is made
// (or, with --resume, picked up) through the headless routes (src/contract/sessions.ts), one turn is sent, its events are printed as plain
// text as they arrive, and the final answer is printed last. The exit code is the turn's: 0 when it ends normally, 1 otherwise.

import { z } from "zod";
import { EventKind, StopReason, StoredEvent } from "../agent/events.ts";
import { PermissionMode } from "../contract/sessions.ts";
import { api, ApiError, route } from "./api.ts";
import { reattachWaitSeconds } from "./agent-shell.ts";
import { CliError, describeError } from "./config.ts";
import { settings } from "./servers.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const BLANK_LINE = "\n\n";
const DATA_FIELD = "data:";
/** The longest tool output printed; the rest is cut, since the answer is what a headless run is for. */
const MAX_OUTPUT_CHARS = 2000;
/** The line printed before the final answer, so a script can find it after the events. */
export const ANSWER_HEADER = "--- answer ---";

/** What a headless run starts with: the agent, the repo a new session works in or the session to resume, its policy, and the prompt. */
export interface HeadlessOptions {
  agent: string;
  prompt: string;
  repo?: string;
  resume?: string;
  policy?: z.infer<typeof PermissionMode>;
  verbose?: boolean;
}

/** A value as one line of text: a string as it is, anything else as JSON. */
const inline = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "");

const clip = (text: string): string => (text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}… (${text.length - MAX_OUTPUT_CHARS} more characters)` : text);

/** One event as the plain text a headless run prints, or undefined for an event it does not print. */
export function renderEvent(event: StoredEvent): string | undefined {
  switch (event.kind) {
    case EventKind.enum.status: return `[status] ${event.status}`;
    case EventKind.enum.text: return event.text;
    case EventKind.enum.thinking: return undefined;
    case EventKind.enum.tool_start: return `[tool] ${event.name} ${inline(event.input)}`;
    case EventKind.enum.tool_end: return `[tool ${event.status}]${event.output === "" ? "" : ` ${clip(event.output)}`}`;
    case EventKind.enum.plan: return ["[plan]", ...event.entries.map((e) => `  ${e.status}: ${e.content}`)].join("\n");
    case EventKind.enum.approval_request: return `[approval] ${event.tool} ${inline(event.input)}: denied (a headless run has no one to ask; see --permissions)`;
    case EventKind.enum.turn_end: return `[turn end] ${event.reason}`;
    case EventKind.enum.error: return `[error] ${event.code}: ${event.message}`;
  }
}

/**
 * What a turn's events add up to: the final answer (the agent's text after its last tool call) and the exit code. A turn ends normally
 * when its last word is a turn end with `end_turn`; an error, a cancel, another stop reason or no end at all is a failure.
 */
export function outcomeOf(events: StoredEvent[]): { answer: string; code: number } {
  let answer: string[] = [];
  let failed = false;
  let reason: StopReason | undefined;
  for (const event of events) {
    if (event.kind === EventKind.enum.tool_start) answer = [];
    if (event.kind === EventKind.enum.text) answer.push(event.text);
    if (event.kind === EventKind.enum.error) failed = true;
    if (event.kind === EventKind.enum.turn_end) reason = event.reason;
  }
  return { answer: answer.join("\n"), code: !failed && reason === StopReason.enum.end_turn ? 0 : 1 };
}

/** Thrown when the event stream is cut before the turn ends: the run reconnects from the last event it printed. */
class StreamCut extends Error {}

/** A turn's events after `after`, as the server streams them (server-sent events), until the turn has ended. */
async function* turnEvents(session: string, turn: string, after: number): AsyncGenerator<StoredEvent> {
  const { url, token, local } = await settings();
  const query = new URLSearchParams({ after: String(after), turn });
  const res = await fetch(`${url}/agent-sessions/${encodeURIComponent(session)}/events?${query}`, {
    headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
  }).catch((err: unknown) => Promise.reject(new StreamCut(describeError(err))));
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => null), local);
  if (!res.body) throw new CliError("the server sent no event stream");
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = res.body.getReader();
  try {
    for (;;) {
      // A body that breaks off is the connection lost mid-stream (undici throws a TypeError).
      const next = await reader.read().catch((err: unknown) => Promise.reject(new StreamCut(describeError(err))));
      if (next.done) return;
      buffer += decoder.decode(next.value, { stream: true });
      for (let end = buffer.indexOf(BLANK_LINE); end !== -1; end = buffer.indexOf(BLANK_LINE)) {
        const data = buffer.slice(0, end).split("\n").filter((l) => l.startsWith(DATA_FIELD)).map((l) => l.slice(DATA_FIELD.length).trim()).join("\n");
        buffer = buffer.slice(end + BLANK_LINE.length);
        if (data !== "") yield StoredEvent.parse(JSON.parse(data));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * The session the turn runs in: with `resume`, an earlier session of this agent on this machine (refused when it is not there), and
 * otherwise a new headless session made with the repo and policy.
 */
async function sessionFor(name: string, options: HeadlessOptions): Promise<string> {
  if (options.resume === undefined) {
    const made = await route("POST /agent-sessions", { body: { machine: name, agent: options.agent, repo: options.repo, policy: options.policy ?? PermissionMode.enum.edits } });
    return made.id;
  }
  if (options.repo !== undefined) throw new CliError("a repo is set when a session starts, not when it resumes");
  const found = (await route("GET /machines/:id/sessions", { params: { id: name } })).find((s) => s.id === options.resume);
  if (!found) throw new CliError(`no session ${options.resume} on ${name}: agentbase sessions ${name} lists them`);
  if (found.agent !== options.agent) throw new CliError(`session ${found.id} runs ${found.agent}, not ${options.agent}`);
  if (found.ended_at !== null) throw new CliError(`session ${found.id} has ended: start a new one`);
  return found.id;
}

/**
 * Runs one turn on `name` and returns the exit code. A signal cancels the turn; its end is still printed. The session is ended as the
 * interactive path ends it (the login the agent refreshed is read back), so it can be resumed later with --resume.
 */
export async function headless(name: string, options: HeadlessOptions): Promise<number> {
  const session = await sessionFor(name, options);
  if (options.verbose) console.error(`  session ${session}`);
  const { turn } = await route("POST /agent-sessions/:id/turns", { params: { id: session }, body: { text: options.prompt } });

  let cancelling = false;
  const onSignal = () => {
    if (cancelling) process.exit(1);
    cancelling = true;
    console.error("cancelling the turn (again to quit at once)");
    void route("POST /agent-sessions/:id/cancel", { params: { id: session } }).catch((err: unknown) => console.error(`could not cancel: ${describeError(err)}`));
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  const events: StoredEvent[] = [];
  try {
    const { timeouts } = (await settings()).config;
    let outage: { since: number; attempt: number } | undefined;
    for (;;) {
      try {
        for await (const event of turnEvents(session, turn, events.at(-1)?.id ?? 0)) {
          outage = undefined;
          events.push(event);
          const line = renderEvent(event);
          if (line !== undefined) console.log(line);
          if (event.kind === EventKind.enum.approval_request) {
            await route("POST /agent-sessions/:id/approvals", { params: { id: session }, body: { request: event.request, decision: "deny" } })
              .catch((err: unknown) => console.error(`could not deny the approval: ${describeError(err)}`));
          }
        }
        break;
      } catch (err) {
        if (!(err instanceof StreamCut)) throw err;
        outage ??= { since: Date.now(), attempt: 0 };
        const wait = reattachWaitSeconds(outage.attempt, timeouts);
        if (Date.now() + wait * 1000 - outage.since > timeouts.reattachWindowSeconds * 1000) {
          console.error(`lost the event stream for ${timeouts.reattachWindowSeconds}s (${err.message}); the turn may still be running in session ${session}`);
          return 1;
        }
        console.error(`event stream lost; reconnecting in ${wait}s`);
        await new Promise((resolve) => setTimeout(resolve, wait * 1000));
        outage.attempt += 1;
      }
    }
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
    await api("POST", "/agent-session/end", z.unknown(), { body: { name, session } })
      .catch((err: unknown) => console.error(`could not end the session cleanly: ${describeError(err)}`));
  }
  const { answer, code } = outcomeOf(events);
  console.log(ANSWER_HEADER);
  console.log(answer);
  if (code !== 0) console.error(`the turn did not end normally; resume the session with --resume ${session}`);
  return code;
}
