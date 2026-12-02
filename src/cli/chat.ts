// `chat` (P4.1 D2, D3). Each line typed is one message, and the session's events print as they arrive. A dropped connection
// is retried from the last event id, so nothing is lost or repeated (G2). Ctrl-C or Ctrl-D leaves the chat and keeps the session.

import { randomUUID } from "node:crypto";
import * as readline from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { Event } from "../storage/entities.ts";
import { ApiError, MessageRef, SessionRef, api, send, sse } from "./api.ts";

/** P1.3 D3: a session in either state never runs another turn (L2), so its stream ends. */
const ENDED: readonly string[] = ["stopped", "failed"];
const Id = z.uuid();

/** Retries wait longer each time, up to a cap, so a flaky network is not hammered. */
const backoff = (failures: number) => Math.min(250 * 2 ** failures, 8000);

/** `target` is an agent name (a new session, with the first line typed as its first message) or a session id (reconnect). */
export async function chat(target: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const quit = new AbortController();
  rl.on("SIGINT", () => rl.close()); // Ctrl-C leaves the chat (Q17, option A)
  rl.on("close", () => quit.abort()); // Ctrl-D does too; so does closing rl once the session has ended
  const sent: string[] = []; // our own lines, so their echo from the server is not printed a second time
  let ended = false;
  let id: string | undefined;

  try {
    const sessionId = Id.safeParse(target).success ? target : await newSession(rl, target, sent, quit.signal);
    id = sessionId;
    const show = render(rl, sent);
    const streaming = follow(sessionId, quit.signal, (e) => {
      ended = show(e);
      return ended;
    }).finally(() => rl.close());
    const input = (async () => {
      for await (const line of rl) await say(rl, sessionId, sent, line);
    })();
    await Promise.all([streaming, input]);
  } catch (err) {
    if (!(err instanceof Error && err.name === "AbortError")) throw err; // an abort is how a leave arrives
  } finally {
    rl.close();
  }
  if (id && !ended) console.log(`\nleft the chat. Session ${id} keeps running; agentbase chat ${id} comes back to it.`);
}

async function newSession(rl: readline.Interface, agent: string, sent: string[], signal: AbortSignal): Promise<string> {
  const message = await firstLine(rl, signal);
  sent.push(message);
  const session = await api("POST", "/sessions", SessionRef, { body: { agent, message, idempotency_key: randomUUID() } });
  console.log(`session ${session.id}`);
  return session.id;
}

/** Asks again on an empty line: a session always starts with a message (P1.3 D1). */
async function firstLine(rl: readline.Interface, signal: AbortSignal): Promise<string> {
  for (;;) {
    const text = (await rl.question("> ", { signal })).trim();
    if (text) return text;
  }
}

async function say(rl: readline.Interface, id: string, sent: string[], line: string): Promise<void> {
  const text = line.trim();
  if (!text) return rl.prompt();
  sent.push(text);
  try {
    await api("POST", `/sessions/${id}/messages`, MessageRef, { body: { message: text, idempotency_key: randomUUID() } });
  } catch (err) {
    sent.splice(sent.lastIndexOf(text), 1);
    if (!(err instanceof ApiError)) throw err;
    console.log(`! ${err.message}`); // e.g. the session is still running (P1.3 D4)
    rl.prompt();
  }
}

/** Prints one event. Returns true when the session has ended. Shows the prompt again when a turn finishes (idle). */
function render(rl: readline.Interface, sent: string[]) {
  const write = (s: string) => process.stdout.write(s);
  return (e: Event): boolean => {
    const p = e.payload;
    switch (e.kind) {
      case "message":
        if (typeof p.delta === "string") write(p.delta);
        else if (p.author === "user") {
          const mine = sent.indexOf(String(p.text));
          if (mine >= 0) sent.splice(mine, 1);
          else write(`\n> ${p.text}\n`);
        }
        return false;
      case "tool_call":
        write(`\n[tool] ${p.name}\n`);
        return false;
      case "tool_result":
        write("[tool result]\n");
        return false;
      case "turn_completed":
        write("\n");
        return false;
      case "turn_failed":
        write(`\n! turn failed: ${p.reason}\n`);
        return false;
      case "session_status":
        if (p.status === "idle") rl.prompt();
        if (ENDED.includes(String(p.status))) {
          write(`session ${p.status}\n`);
          return true;
        }
        return false;
      default:
        return false;
    }
  };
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
