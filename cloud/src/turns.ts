// Agent sessions and turns (P4.1). A session is one agent's conversation on a machine. A turn is one headless run of that agent in the
// sandbox: its output goes to a log file there. The User object's alarm runs the turn's pump job, which reads the log from the stored
// offset, and the turn's approval mailbox from its own offset (P5.2). Each tick stores its events, its approval requests and both offsets in
// one transaction. A tick that fails stores nothing, so the next tick reads the same bytes again. Events reach clients over SSE, resuming
// from Last-Event-ID.
import { z } from "zod";
import { HttpError, invalidRequest, jsonBody, quotaExceeded } from "./http";
import { principalOf, userObject, type RouteContext, type UserStub } from "./access";
import { CLOUD_PROVIDERS } from "./drivers";
import { ensureRunning, machineOf, providerCall, requireKey, sessionView, type MachineRow, type SessionRow } from "./machines";
import { headlessAgent, type HeadlessAgent, HEADLESS_AGENT_NAMES } from "./agents";
import { base64, gitBindingOf, gitScript, type GitConnectionRow } from "./git";
import { approvalSettings } from "./approvals";
import { DEFAULT_CONNECTION_NAME, type LoginProvider } from "./providers";
import { keyringOf, loadSettings, type Settings } from "./settings";
import { log } from "./log";
import { storeRefreshedLogin, type StoredLogin } from "./logins";
import { openColumn } from "./vault";
import type { Env } from "./env";
import type { SandboxDriver } from "./e2b";
import type { User } from "./user";
import { createNormalizer, toolKindOf } from "../../src/agents/claude-code/stream.ts";
import { allowedWithoutAsking, CLAUDE_MODE } from "../../src/agents/claude-code/policy.ts";
import { EventKind, StoredEvent, type NewEvent } from "../../src/agent/events.ts";
import { MailboxLine, mailboxOf, parseJson, PermissionMode, placeApprovals } from "../../src/agent/approvals.ts";
import { quote } from "../../src/sandbox/shell.ts";
import { chunkCommand, readNewLines } from "../../src/sandbox/log-read.ts";
import { sessionWorkdir } from "../../src/agents/paths.ts";
import { workspaceCommand } from "../../src/session/workspace.ts";
import { EventsQuery } from "../../src/contract/sessions.ts";

/** Where a turn keeps its prompt and its log, under the sandbox user's home. The turn's id names the directory, so it needs no quoting. */
const TURN_ROOT = "$HOME/.agentbase/turns";
const logOf = (turn: string): string => `${TURN_ROOT}/${turn}/log`;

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

/** The command that prints the login file a headless agent keeps in the sandbox, after a run. Empty output when the file is not there. */
const loginReadBackOf = (loginFile: string): string => `cat "$HOME/${loginFile}" 2>/dev/null || true`;

/** The job that pumps one turn. The name is the job's key in the object. */
export const pumpJob = (turn: string): string => `pump:${turn}`;
export const turnOfJob = (name: string): string | null => (name.startsWith("pump:") ? name.slice("pump:".length) : null);

// --- Bodies and rows ---

export const sessionCreate = z.strictObject({
  agent: z.enum(HEADLESS_AGENT_NAMES),
  /** Passed to the agent as its model flag. Letters, digits and . _ : - only, since it goes on a command line. */
  model: z.string().regex(/^[A-Za-z0-9._:-]{1,100}$/).optional(),
  /** What the session may do without asking. Defaults to ask, as the local server does. */
  policy: PermissionMode.default(PermissionMode.enum.ask),
});

/** The text of a turn, the prompt the agent answers. Its size limit is a setting. The field is `text`, as the local server's (src/api/routes.ts). */
export const turnCreate = (maxBytes: number) =>
  z.strictObject({
    text: z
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
  approval_offset: z.number().int(),
  created_at: z.string(),
  ended_at: z.string().nullable(),
});
export type TurnRow = z.infer<typeof turnRow>;

/** What one tick of the log read and decided. consumed is the bytes of complete lines, which the offset moves past. */
export interface Tick {
  consumed: number;
  events: NewEvent[];
  exit: number | null;
}

/** The complete lines in new bytes: the lines up to the last newline, and their length in bytes. A last line with no newline waits for the next tick. */
function completeLines(text: string): { lines: string[]; consumed: number } {
  const end = text.lastIndexOf("\n");
  if (end < 0) return { lines: [], consumed: 0 };
  const complete = text.slice(0, end + 1);
  return { lines: complete.split("\n").filter((line) => line !== ""), consumed: Buffer.byteLength(complete, "utf8") };
}

/**
 * Turns the new bytes of a log into events. Only complete lines are consumed. Blank lines are passed over. The exit line ends the turn,
 * and nothing after it is read.
 */
export function planTick(text: string, normalize: (line: string) => NewEvent[]): Tick {
  const { lines, consumed } = completeLines(text);
  const events: NewEvent[] = [];
  let exit: number | null = null;
  for (const line of lines) {
    const mark = EXIT_LINE.exec(line);
    if (mark) {
      exit = Number(mark[1]);
      break;
    }
    events.push(...normalize(line));
  }
  return { consumed, events, exit };
}

/** The approval requests in new mailbox bytes. A complete line that is not a request is passed over, as a line of the log is. */
function planMailbox(text: string): { requests: z.infer<typeof MailboxLine>[]; consumed: number } {
  const { lines, consumed } = completeLines(text);
  const requests = lines.flatMap((line) => {
    const parsed = MailboxLine.safeParse(parseJson(line));
    return parsed.success ? [parsed.data] : [];
  });
  return { requests, consumed };
}

// --- The sandbox commands ---

/**
 * Makes the session's working directory (its repo's worktree, or an empty directory), writes the turn's prompt and the agent's login into the
 * sandbox, both owner-only, and places the approval hook when the policy asks. One command, before the run starts.
 */
function setupScript(input: { turn: string; workspace: string; prompt: string; loginFile: string; login: string; asks: boolean }): string {
  const dir = `${TURN_ROOT}/${input.turn}`;
  return [
    "set -e",
    input.workspace,
    `(umask 077 && mkdir -p "${dir}" && printf %s ${base64(input.prompt)} | base64 -d > "${dir}/prompt")`,
    `(umask 077 && mkdir -p "$(dirname "$HOME/${input.loginFile}")" && printf %s ${base64(input.login)} | base64 -d > "$HOME/${input.loginFile}")`,
    ...(input.asks ? [placeApprovals(input.turn)] : []),
  ].join("\n");
}

/** The agent's headless run, in the session's working directory: the prompt on stdin, its output appended to the log, then the exit line. */
function turnCommand(input: { agent: HeadlessAgent; policy: PermissionMode; turn: string; session: string; resume: boolean; model: string | null; hooks: string | null }): string {
  const dir = `${TURN_ROOT}/${input.turn}`;
  const conversation = input.resume ? ["--resume", input.session] : ["--session-id", input.session];
  const model = input.model ? ["--model", quote(input.model)] : [];
  const hooks = input.hooks === null ? [] : ["--settings", quote(input.hooks)];
  const argv = [input.agent.binary, "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", CLAUDE_MODE[input.policy], ...model, ...conversation, ...hooks];
  return `cd ${sessionWorkdir(input.session)} && ${argv.join(" ")} < "${dir}/prompt" >> "${dir}/log" 2>&1; s=$?; { echo; echo "agentbase-exit:$s"; } >> "${dir}/log"`;
}

/** The new complete lines of a file in the sandbox past `offset`, read a chunk per command through the driver. Empty when there are none yet. */
async function readFile(driver: SandboxDriver, apiKey: string, sandbox: string, timeoutMinutes: number, chunkBytes: number, path: string, offset: number): Promise<string> {
  const lines = await readNewLines(async (at) => {
    const out = await driver.run(apiKey, sandbox, chunkCommand(path, at, chunkBytes), timeoutMinutes);
    return Buffer.from(z.base64().parse(out), "base64");
  }, offset, chunkBytes);
  return lines.toString("utf8");
}

// --- Handlers: sessions and turns ---

/**
 * Opens a headless session on a machine: starts the sandbox if needed, writes the git credentials into it, and records the session with its
 * agent, model and policy. Shared by POST /machines/:id/sessions and POST /agent-sessions (agent-sessions.ts).
 */
export async function openSession(
  env: Env,
  user: UserStub,
  userId: string,
  row: MachineRow,
  options: { agent: string; model: string | null; policy: PermissionMode; repo: string | null },
): Promise<SessionRow> {
  const running = await ensureRunning(env, user, userId, row);
  const apiKey = await requireKey(env, user, userId, running);
  const driver = CLOUD_PROVIDERS[running.provider];
  const keyring = keyringOf(env);
  const bindings = (await user.gitConnections(userId)).flatMap((connection: GitConnectionRow) => {
    const binding = gitBindingOf(connection, keyring);
    return binding ? [binding] : [];
  });
  const script = gitScript(bindings);
  if (script !== null) {
    await providerCall(driver, () => driver.run(apiKey, running.provider_sandbox_id!, script, running.timeout_minutes));
  }
  return user.insertSession(userId, { id: crypto.randomUUID(), machine_id: running.id, ...options });
}

/** POST /machines/:id/sessions. The session on the machine named by the path (openSession). */
export async function startSession(ctx: RouteContext): Promise<Response> {
  const body = await jsonBody(ctx.request, sessionCreate);
  const { user, userId, row } = await machineOf(ctx, ctx.params.id);
  const stored = await openSession(ctx.env, user, userId, row, { agent: body.agent, model: body.model ?? null, policy: body.policy, repo: null });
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
  const machine = await user.machine(userId, session.machine_id);
  if (!machine) throw new HttpError(409, "the session's machine was deleted");

  // The sandbox is up before the turn is reserved, so a failed start leaves no running turn behind.
  const resume = await user.hasTurns(userId, session.id);
  const running = await ensureRunning(ctx.env, user, userId, machine);
  const apiKey = await requireKey(ctx.env, user, userId, running);

  const turn = crypto.randomUUID();
  const reserved = await user.reserveTurn(userId, session.id, turn, body.text, pumpAt(settings.PUMP_SECONDS), settings.QUOTA_CONCURRENT_TURNS);
  if (reserved === "busy") throw new HttpError(409, "a turn of this session is still running");
  if (reserved === "ended") throw new HttpError(409, "this session has ended: start a new one");
  if (reserved === "missing") throw new HttpError(404, "not found");
  if (reserved === "quota") throw quotaExceeded("concurrent_turns", settings.QUOTA_CONCURRENT_TURNS);

  const driver = CLOUD_PROVIDERS[running.provider];
  const sandbox = running.provider_sandbox_id!;
  const allowed = allowedWithoutAsking(session.policy);
  try {
    const plainLogin = openColumn(keyringOf(ctx.env), login.sealed, login.key_id);
    await providerCall(driver, () =>
      driver.run(
        apiKey,
        sandbox,
        setupScript({ turn, workspace: workspaceCommand(session.id, session.repo), prompt: body.text, loginFile: agent.headless.loginFile, login: plainLogin, asks: allowed !== null }),
        running.timeout_minutes,
      ),
    );
    const command = turnCommand({
      agent,
      policy: session.policy,
      turn,
      session: session.id,
      resume,
      model: session.model,
      hooks: allowed === null ? null : approvalSettings(turn, allowed, settings),
    });
    const pid = await providerCall(driver, () => driver.start(apiKey, sandbox, command, running.timeout_minutes));
    await user.startedTurn(userId, turn, { sandbox, pid: String(pid), log_path: logOf(turn), login });
  } catch (err) {
    await user.failTurn(userId, turn, "start", "the turn did not start");
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, "the turn did not start; nothing ran");
  }
  // The local server's answer (src/api/routes.ts): the turn's id as `turn`, and its state.
  return Response.json({ turn, state: "running" }, { status: 202 });
}

// --- Events: SSE ---

const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The Last-Event-ID a client resumes after. A missing or bad value starts from the first event. */
function lastEventId(header: string | null): number {
  const id = Number(header ?? 0);
  return Number.isInteger(id) && id >= 0 ? id : 0;
}

/** Where a stream starts: the Last-Event-ID header when the client sends one (SSE's own resume), else the `after` query (EventsQuery). */
function streamStart(request: Request, after: number): number {
  const header = request.headers.get("last-event-id");
  return header === null ? after : lastEventId(header);
}

const frame = (event: StoredEvent): string => `id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;

/**
 * GET /agent-sessions/:id/events, as text/event-stream. Each event's id is its sequence number. The stream sends the events after
 * Last-Event-ID (or `after`), follows new ones, and closes once no turn of the session runs. With `turn`, it carries that turn's events only,
 * and closes once that turn ends. A turn's final state is written in the same transaction as its last event, so a stream that sees no
 * running turn has already sent everything.
 */
export async function streamEvents(ctx: RouteContext): Promise<Response> {
  const userId = principalOf(ctx).user_id;
  const user = userObject(ctx.env, userId);
  const sessionId = ctx.params.id;
  if (!(await user.sessionRow(userId, sessionId))) throw new HttpError(404, "not found");
  const query = EventsQuery.safeParse(Object.fromEntries(new URL(ctx.request.url).searchParams));
  if (!query.success) throw invalidRequest(query.error);
  const turn = query.data.turn ?? null;
  if (turn !== null && !(await user.turnInSession(userId, sessionId, turn))) throw new HttpError(404, "not found");
  const settings = loadSettings(ctx.env);

  let cursor = streamStart(ctx.request, query.data.after);
  let lastWrite = Date.now();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (cancelled) return;
        const running = await user.hasRunningTurn(userId, sessionId, turn);
        const events = (await user.eventsAfter(userId, sessionId, cursor, turn)).map((row) => StoredEvent.parse({ id: row.id, ...JSON.parse(row.payload) }));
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

/** The ISO time `seconds` from now: when the next tick of a job runs. */
const pumpAt = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString();

/**
 * Runs every pump job the object's alarm is due for. A tick that throws is counted; the object retries it at the next interval. After
 * PUMP_MAX_FAILURES failed ticks in a row, the turn fails with cause `pump`. The alarm that called this arms the next one.
 */
export async function runDueJobs(user: User, env: Env, now: Date): Promise<void> {
  const settings = loadSettings(env);
  for (const job of user.dueJobs(now.toISOString())) {
    const turn = turnOfJob(job.name);
    if (turn === null) {
      user.endJob(job.name);
      continue;
    }
    try {
      await pumpTurn(user, env, turn, settings);
    } catch (err) {
      const failures = user.jobFailed(job.name, new Date(now.getTime() + settings.PUMP_SECONDS * 1000).toISOString());
      log("error", "turn pump tick failed", { failures, error: err instanceof Error ? err.name : "unknown" });
      const context = user.turnContext(turn);
      if (failures >= settings.PUMP_MAX_FAILURES && context !== null) {
        await user.failTurn(context.user_id, turn, "pump", "the pump could not read the turn's output");
      }
    }
  }
}

/**
 * One tick: read the turn's new log bytes and, when the policy asks, its approval mailbox from the stored offsets. Store their events, the
 * approval requests and both offsets, and end the turn if the run has exited.
 */
async function pumpTurn(user: User, env: Env, turn: string, settings: Settings): Promise<void> {
  const context = user.turnContext(turn);
  if (context === null || context.turn.state !== "running") {
    user.endJob(pumpJob(turn));
    return;
  }
  const { turn: row, agent, machine, policy, login } = context;
  if (machine === null) {
    await user.failTurn(context.user_id, turn, "sandbox_gone", "the machine was deleted");
    return;
  }
  if (row.sandbox === null) throw new Error("turn has no sandbox yet");

  const driver = CLOUD_PROVIDERS[machine.provider];
  const sealed = user.providerSecret(context.user_id, machine.provider, machine.connection ?? DEFAULT_CONNECTION_NAME);
  if (sealed === null) throw new Error("no provider key for the turn's machine");
  const apiKey = openColumn(keyringOf(env), sealed.sealed, sealed.key_id);

  let log: string;
  let mailbox = "";
  try {
    log = await readFile(driver, apiKey, row.sandbox, machine.timeout_minutes, settings.POLL_CHUNK_BYTES, logOf(turn), row.read_offset);
    if (allowedWithoutAsking(policy) !== null) {
      mailbox = await readFile(driver, apiKey, row.sandbox, machine.timeout_minutes, settings.POLL_CHUNK_BYTES, mailboxOf(turn), row.approval_offset);
    }
  } catch (err) {
    if (driver.isGone(err)) {
      await user.failTurn(context.user_id, turn, "sandbox_gone", "the sandbox is gone");
      return;
    }
    throw err;
  }

  const tick = planTick(log, normalizerOf(agent)());
  const box = planMailbox(mailbox);
  const events: NewEvent[] = [
    ...tick.events,
    ...box.requests.map((line): NewEvent => ({ kind: EventKind.enum.approval_request, request: line.id, tool: line.tool, tool_kind: toolKindOf(line.tool), input: line.input })),
  ];
  if (tick.exit !== null && tick.exit !== 0) {
    events.push({ kind: EventKind.enum.error, code: "exited", message: `the agent exited with status ${tick.exit}` });
  }
  if (tick.exit === 0) events.push({ kind: EventKind.enum.turn_end, reason: "end_turn" });
  // The run has exited, so its sandbox holds the login as the agent left it: a refreshed one is stored before the turn is ended, while the
  // sandbox is still at hand.
  if (tick.exit !== null) await keepRunLogin(env, user, context.user_id, agent, driver, machine, row.sandbox, apiKey, login);
  await user.commitTick(context.user_id, turn, {
    consumed: tick.consumed,
    approvalsConsumed: box.consumed,
    events,
    requests: box.requests,
    outcome: tick.exit === null ? null : tick.exit === 0 ? "done" : "failed",
    next: { quiet: pumpAt(settings.PUMP_SECONDS), open: pumpAt(settings.APPROVAL_PUMP_SECONDS) },
  });
}

/**
 * Stores the login a run left in its sandbox, when the agent refreshed it (logins.ts). The run's events are kept whatever happens here: a
 * failed read-back is logged, and the next run then has the stored login as it was.
 */
async function keepRunLogin(
  env: Env,
  user: User,
  userId: string,
  agent: string,
  driver: SandboxDriver,
  machine: MachineRow,
  sandbox: string,
  apiKey: string,
  login: StoredLogin | null,
): Promise<void> {
  const headless = headlessAgent(agent);
  if (headless === null || login === null) return;
  try {
    const readBack = await driver.run(apiKey, sandbox, loginReadBackOf(headless.headless.loginFile), machine.timeout_minutes);
    await storeRefreshedLogin(env, user, userId, headless.provider as LoginProvider, login, readBack);
  } catch (err) {
    log("error", "turn login read-back failed", { error: err instanceof Error ? err.name : "unknown" });
  }
}
