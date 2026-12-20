// Agent sessions and turns (P4.1). A session is one agent's conversation on a machine. A turn is one headless run of that agent in the
// sandbox: its output goes to a log file there. The User object's alarm runs the turn's pump job, which reads the log from the stored
// offset. Each tick stores its events and the new offset in one transaction. A tick that fails stores nothing, so the next tick reads the
// same bytes again. Events reach clients over SSE, resuming from Last-Event-ID.
import { z } from "zod";
import { HttpError, jsonBody } from "./http";
import { principalOf, userObject, type RouteContext } from "./access";
import { DRIVERS, ensureRunning, machineOf, providerCall, requireKey, sessionView } from "./machines";
import { headlessAgent, type HeadlessAgent, HEADLESS_AGENT_NAMES } from "./agents";
import { base64, gitBindingOf, gitScript, type GitConnectionRow } from "./git";
import { keyringOf, DEFAULT_CONNECTION_NAME } from "./providers";
import { loadSettings, type Settings } from "./settings";
import { log } from "./log";
import { openColumn } from "./vault";
import type { Env } from "./env";
import type { User } from "./user";
import { createNormalizer } from "../../src/agents/claude-code/stream.ts";
import { EventKind, StoredEvent, type NewEvent } from "../../src/agent/events.ts";
import { quote } from "../../src/sandbox/shell.ts";
import { IDLE_JOB, runIdlePass } from "./idle";

/** Where a turn keeps its prompt and its log, under the sandbox user's home. The turn's id names the directory, so it needs no quoting. */
const TURN_ROOT = "$HOME/.agentbase/turns";

/** The line a turn's command writes after the agent exits, with the exit status. The agent's own output never has this form. */
const EXIT_LINE = /^agentbase-exit:(\d+)$/;

/** Events kept at most once per turn. A failed model call is reported by two lines, and the stream sends it once. */
export const ONCE_PER_TURN = new Set<string>([EventKind.enum.error, EventKind.enum.turn_end]);

/** The normalizer for each agent that runs turns: its log's lines, in, and the events they make out. */
const NORMALIZERS: Record<string, () => (line: string) => NewEvent[]> = { "claude-code": createNormalizer };

const normalizerOf = (agent: string): (() => (line: string) => NewEvent[]) => {
  const make = NORMALIZERS[agent];
  if (!make) throw new Error(`no normalizer for headless agent ${agent}`);
  return make;
};

/** The job that pumps one turn. The name is the job's key in the object. */
export const pumpJob = (turn: string): string => `pump:${turn}`;
export const turnOfJob = (name: string): string | null => (name.startsWith("pump:") ? name.slice("pump:".length) : null);

// --- Bodies and rows ---

export const sessionCreate = z.strictObject({
  agent: z.enum(HEADLESS_AGENT_NAMES),
  /** Passed to the agent as its model flag. Letters, digits and . _ : - only, since it goes on a command line. */
  model: z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/).optional(),
});

/** The prompt of a turn. Its size limit is a setting. */
export const turnCreate = (maxBytes: number) =>
  z.strictObject({
    prompt: z
      .string()
      .min(1)
      .refine((text) => Buffer.byteLength(text, "utf8") <= maxBytes, `must be at most ${maxBytes} bytes`),
  });

/** A turn as the object stores it. read_offset is the end of the last complete log line whose events are stored. */
export const turnRow = z.object({
  id: z.string(),
  session: z.string(),
  prompt: z.string(),
  state: z.enum(["running", "done", "cancelled", "failed"]),
  sandbox: z.string().nullable(),
  pid: z.string().nullable(),
  log_path: z.string().nullable(),
  read_offset: z.number().int(),
  created_at: z.string(),
  ended_at: z.string().nullable(),
});
export type TurnRow = z.infer<typeof turnRow>;

/** What one tick of the pump read and decided. consumed is the bytes of complete lines, which the offset moves past. */
export interface Tick {
  consumed: number;
  events: NewEvent[];
  exit: number | null;
}

/**
 * Turns the new bytes of a log into events. Only complete lines are consumed: a last line with no newline is read again with the rest of
 * its line, on the next tick. Blank lines are passed over. The exit line ends the turn, and nothing after it is read.
 */
export function planTick(text: string, normalize: (line: string) => NewEvent[]): Tick {
  const end = text.lastIndexOf("\n");
  if (end < 0) return { consumed: 0, events: [], exit: null };
  const complete = text.slice(0, end + 1);
  const events: NewEvent[] = [];
  let exit: number | null = null;
  for (const line of complete.split("\n")) {
    if (line === "") continue;
    const mark = EXIT_LINE.exec(line);
    if (mark) {
      exit = Number(mark[1]);
      break;
    }
    events.push(...normalize(line));
  }
  return { consumed: Buffer.byteLength(complete, "utf8"), events, exit };
}

// --- The sandbox commands ---

/** Writes the turn's prompt and the agent's login into the sandbox, both owner-only. One command, before the run starts. */
function setupScript(turn: string, prompt: string, loginFile: string, login: string): string {
  const dir = `${TURN_ROOT}/${turn}`;
  return [
    "set -e",
    `(umask 077 && mkdir -p "${dir}" && printf %s ${base64(prompt)} | base64 -d > "${dir}/prompt")`,
    `(umask 077 && mkdir -p "$(dirname "$HOME/${loginFile}")" && printf %s ${base64(login)} | base64 -d > "$HOME/${loginFile}")`,
  ].join("\n");
}

/** The agent's headless run: the prompt on stdin, its output appended to the log, then the exit line. */
function turnCommand(input: { agent: HeadlessAgent; mode: string; turn: string; session: string; resume: boolean; model: string | null }): string {
  const dir = `${TURN_ROOT}/${input.turn}`;
  const conversation = input.resume ? ["--resume", input.session] : ["--session-id", input.session];
  const model = input.model ? ["--model", quote(input.model)] : [];
  const argv = [input.agent.binary, "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", input.mode, ...model, ...conversation];
  return `${argv.join(" ")} < "${dir}/prompt" >> "${dir}/log" 2>&1; s=$?; { echo; echo "agentbase-exit:$s"; } >> "${dir}/log"`;
}

/** The new bytes of a log, from the offset. Empty when the log does not exist yet. */
const readCommand = (turn: string, offset: number): string => `tail -c +${offset + 1} "${TURN_ROOT}/${turn}/log" 2>/dev/null; true`;

// --- Handlers: sessions and turns ---

/** POST /machines/:id/sessions. Starts the sandbox if needed, writes the git credentials into it, and records the session. */
export async function startSession(ctx: RouteContext): Promise<Response> {
  const body = await jsonBody(ctx.request, sessionCreate);
  const { user, userId, row } = await machineOf(ctx);
  const running = await ensureRunning(ctx.env, user, userId, row);
  const apiKey = await requireKey(ctx.env, user, userId, running);
  const driver = DRIVERS[running.provider];
  const keyring = keyringOf(ctx.env);
  const bindings = (await user.gitConnections(userId)).flatMap((connection: GitConnectionRow) => {
    const binding = gitBindingOf(connection, keyring);
    return binding ? [binding] : [];
  });
  const script = gitScript(bindings);
  if (script !== null) {
    await providerCall(driver, () => driver.run(apiKey, running.provider_sandbox_id!, script, running.timeout_minutes));
  }
  const stored = await user.insertSession(userId, {
    id: crypto.randomUUID(),
    machine_id: running.id,
    agent: body.agent,
    model: body.model ?? null,
    policy: "all",
  });
  return Response.json(sessionView.parse(stored), { status: 201 });
}

/** POST /agent-sessions/:id/turns. Starts one headless run and returns at once; its events arrive through the pump and the stream. */
export async function startTurn(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const settings = loadSettings(ctx.env);
  const body = await jsonBody(ctx.request, turnCreate(settings.MAX_PROMPT_BYTES));
  const user = userObject(ctx.env, userId);

  const session = await user.sessionRow(userId, ctx.params.id);
  if (!session) throw new HttpError(404, "not found");
  if (session.ended_at !== null) throw new HttpError(409, "this session has ended: start a new one");
  const agent = headlessAgent(session.agent);
  if (!agent) throw new HttpError(409, `${session.agent} runs interactive sessions only`);
  const login = await user.subscriptionSealed(userId, agent.provider);
  if (!login) throw new HttpError(409, `no ${agent.provider} login is saved; add one with POST /subscriptions`);
  const mode = agent.headless.modes[session.policy];
  if (!mode) throw new HttpError(409, `${session.agent} cannot run a session with policy ${session.policy} yet`);
  const machine = await user.machine(userId, session.machine_id);
  if (!machine) throw new HttpError(409, "the session's machine was deleted");

  // The sandbox is up before the turn is reserved, so a failed start leaves no running turn behind.
  const resume = await user.hasTurns(userId, session.id);
  const running = await ensureRunning(ctx.env, user, userId, machine);
  const apiKey = await requireKey(ctx.env, user, userId, running);

  const turn = crypto.randomUUID();
  const reserved = await user.reserveTurn(userId, session.id, turn, body.prompt, nextPumpAt(settings));
  if (reserved === "busy") throw new HttpError(409, "a turn of this session is still running");
  if (reserved === "ended") throw new HttpError(409, "this session has ended: start a new one");
  if (reserved === "missing") throw new HttpError(404, "not found");

  const driver = DRIVERS[running.provider];
  const sandbox = running.provider_sandbox_id!;
  const logPath = `${TURN_ROOT}/${turn}/log`;
  try {
    const plainLogin = openColumn(keyringOf(ctx.env), login.sealed, login.key_id);
    await providerCall(driver, () =>
      driver.run(apiKey, sandbox, setupScript(turn, body.prompt, agent.headless.loginFile, plainLogin), running.timeout_minutes),
    );
    const command = turnCommand({ agent, mode, turn, session: session.id, resume, model: session.model });
    const pid = await providerCall(driver, () => driver.start(apiKey, sandbox, command, running.timeout_minutes));
    await user.startedTurn(userId, turn, { sandbox, pid: String(pid), log_path: logPath });
  } catch (err) {
    await user.failTurn(userId, turn, "start", "the turn did not start");
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, "the turn did not start; nothing ran");
  }
  return Response.json({ id: turn, session: session.id, state: "running" }, { status: 201 });
}

// --- Events: SSE ---

const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The Last-Event-ID a client resumes after. A missing or bad value starts from the first event. */
function lastEventId(header: string | null): number {
  const id = Number(header ?? 0);
  return Number.isInteger(id) && id >= 0 ? id : 0;
}

const frame = (event: StoredEvent): string => `id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;

/**
 * GET /agent-sessions/:id/events, as text/event-stream. Each event's id is its sequence number. The stream sends the events after
 * Last-Event-ID, follows new ones, and closes once no turn of the session runs. A turn's final state is written in the same transaction as
 * its last event, so a stream that sees no running turn has already sent everything.
 */
export async function streamEvents(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  const sessionId = ctx.params.id;
  if (!(await user.sessionRow(userId, sessionId))) throw new HttpError(404, "not found");
  const settings = loadSettings(ctx.env);

  let cursor = lastEventId(ctx.request.headers.get("last-event-id"));
  let lastWrite = Date.now();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (cancelled) return;
        const running = await user.hasRunningTurn(userId, sessionId);
        const events = (await user.eventsAfter(userId, sessionId, cursor)).map((row) => StoredEvent.parse({ id: row.id, ...JSON.parse(row.payload) }));
        for (const event of events) {
          cursor = event.id;
          controller.enqueue(encoder.encode(frame(event)));
          lastWrite = Date.now();
        }
        if (!running) {
          controller.close();
          return;
        }
        if (Date.now() - lastWrite >= settings.STREAM_KEEPALIVE_SECONDS * 1000) {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
          lastWrite = Date.now();
        }
        await sleep(settings.STREAM_POLL_SECONDS * 1000);
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
}

// --- The pump: run by the User object's alarm ---

const nextPumpAt = (settings: Settings): string => new Date(Date.now() + settings.PUMP_SECONDS * 1000).toISOString();

/**
 * Runs every job the object's alarm is due for: the idle check (idle.ts), and the pump jobs. A pump tick that throws is counted; the object
 * retries it at the next interval. After PUMP_MAX_FAILURES failed ticks in a row, the turn fails with cause `pump`. Then the alarm is set
 * for the next job, or cleared.
 */
export async function runDueJobs(user: User, env: Env, now: Date): Promise<void> {
  const settings = loadSettings(env);
  for (const job of user.dueJobs(now.toISOString())) {
    if (job.name === IDLE_JOB) {
      await runIdlePass(user, env, now);
      continue;
    }
    const turn = turnOfJob(job.name);
    if (turn === null) {
      user.endJob(job.name);
      continue;
    }
    try {
      await pumpTurn(user, env, turn, settings);
    } catch (err) {
      const failures = user.jobFailed(job.name, new Date(now.getTime() + settings.PUMP_SECONDS * 1000).toISOString());
      log("warn", "turn pump tick failed", { failures, error: err instanceof Error ? err.name : "unknown" });
      const context = user.turnContext(turn);
      if (failures >= settings.PUMP_MAX_FAILURES && context !== null) {
        await user.failTurn(context.user_id, turn, "pump", "the pump could not read the turn's output");
      }
    }
  }
  await user.rearm();
}

/** One tick: read the turn's new log bytes, store their events and the new offset, and end the turn if the run has exited. */
async function pumpTurn(user: User, env: Env, turn: string, settings: Settings): Promise<void> {
  const context = user.turnContext(turn);
  if (context === null || context.turn.state !== "running") {
    user.endJob(pumpJob(turn));
    return;
  }
  const { turn: row, agent, machine } = context;
  if (machine === null) {
    await user.failTurn(context.user_id, turn, "sandbox_gone", "the machine was deleted");
    return;
  }
  if (row.sandbox === null) throw new Error("turn has no sandbox yet");

  const driver = DRIVERS[machine.provider];
  const sealed = user.providerSecret(context.user_id, machine.provider, machine.connection ?? DEFAULT_CONNECTION_NAME);
  if (sealed === null) throw new Error("no provider key for the turn's machine");
  const apiKey = openColumn(keyringOf(env), sealed.sealed, sealed.key_id);

  let text: string;
  try {
    text = await driver.run(apiKey, row.sandbox, readCommand(turn, row.read_offset), machine.timeout_minutes);
  } catch (err) {
    if (driver.isGone(err)) {
      await user.failTurn(context.user_id, turn, "sandbox_gone", "the sandbox is gone");
      return;
    }
    throw err;
  }

  const tick = planTick(text, normalizerOf(agent)());
  const events = [...tick.events];
  if (tick.exit !== null && tick.exit !== 0) {
    events.push({ kind: EventKind.enum.error, code: "exited", message: `the agent exited with status ${tick.exit}` });
  }
  if (tick.exit === 0) events.push({ kind: EventKind.enum.turn_end, reason: "end_turn" });
  await user.commitTick(context.user_id, turn, {
    consumed: tick.consumed,
    events,
    outcome: tick.exit === null ? null : tick.exit === 0 ? "done" : "failed",
    next: nextPumpAt(settings),
  });
}
