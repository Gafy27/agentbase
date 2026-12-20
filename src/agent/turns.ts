// Agent sessions and turns. An agent session is one agent's session (src/agents/registry.ts) on one of the user's machines, driven by the
// ACP adapter over HTTP. A turn is one headless run of an agent that has headless runs (AgentProvider.headless), in that session's sandbox. A pump in this process starts the run and reads its log by offset;
// each line's events are stored in one transaction with the new offset, and only then does the event stream send them. The pump runs in the
// background and resumes from the stored offset, so a provider timeout does not end a turn and a restart loses nothing.

import { randomUUID } from "node:crypto";
import { type NewEvent, ErrorCode, EventKind, RunStatus, StopReason, TurnState, type StoredEvent } from "./events.ts";
import { answerCommand, Decision, hookCommand, MailboxLine, mailboxOf, parseJson, PermissionMode, placeApprovals } from "./approvals.ts";
import { ProviderName } from "../sandbox/record.ts";
import { type Runner, sandboxRunner } from "./runner.ts";
import { placeFile } from "../agents/files.ts";
import { freshenLogins, keepRefreshedLogin, loginFor, placeLoginFile, type Login } from "../agents/login.ts";
import { keepAdeLogins } from "../ades/logins.ts";
import { agentNamed } from "../agents/registry.ts";
import type { AgentProvider, HeadlessRun } from "../agents/agent.ts";
import { CONFIG_DIR_WORD, sessionDir, sessionDirPath, sessionHome, sessionRoot, sessionWorkdir } from "../agents/paths.ts";
import { seedCommand } from "../agents/seed.ts";
import { bundlePath, bundleUpload, bundleWorkspaceCommand, patchApplyCommand, patchPath, patchUpload, workspaceCommand } from "../session/workspace.ts";
import { adapterOf, endAgentSession, ENV_FILE, runningSandbox, type SessionDeps } from "../session/interactive.ts";
import { envFile, placeFiles, planLaunch } from "../session/launch.ts";
import { boxToolsReport, unconnectedNotice } from "../composio/box.ts";
import { ProviderTimeoutError } from "../sandbox/adapter.ts";
import { Cause, CauseError, type Finding } from "./failures.ts";
import { SandboxGoneError } from "../ports.ts";
import {
  addTurn, approvalRequested, clearMachineSandbox, ConflictError, eventsAfter, getMachine, hasStartedTurn, machineById, markSessionEnded, NotFoundError,
  recordMailbox, recordTurn, runningTurnOf, runningTurns, sessionBundle, sessionById, sessionPatch, setSessionModel, setSessionPatch, setTurnStarted, setSessionBundle, turnById, addAgentSession, type Db,
} from "../storage/store.ts";
import type { AgentSessionRow, MachineRow, TurnRow } from "../storage/entities.ts";
import { machineView } from "../storage/entities.ts";

/** The timing settings of the pump (config.timeouts). */
export interface Timing {
  pollMs: number;
  pollMaxMs: number;
  pollGrowth: number;
  providerRetries: number;
  streamMs: number;
  /** How long the hook waits for an answer before it denies, and how much longer the agent's own hook timeout is. */
  approvalSeconds: number;
  approvalGraceSeconds: number;
}

export interface AgentDeps {
  db: Db;
  session: SessionDeps;
  timing: Timing;
  /** The runner of a machine. Defaults to the machine's provider sandbox; a test puts a fake in its place. */
  runnerFor?: (user: string, machine: MachineRow) => Runner;
}

/** A model choice the session's agent does not run. The API answers it as an unprocessable input. */
export class ModelRefusedError extends Error {}

/** The newline that ends each line of the log. */
const NEWLINE = "\n";


const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The machine with this name, or the cause the client shows for an unknown one. */
const machineNamed = (db: Db, user: string, name: string): MachineRow => {
  try {
    return getMachine(db, user, name);
  } catch (err) {
    if (err instanceof NotFoundError) throw new CauseError(Cause.enum.unknown_machine, `no machine named ${name}`);
    throw err;
  }
};

/** No subscription login for the user. The text names the fix, which is the same for an expired login. */
/** The headless runs of the agent with this name. An agent without them cannot run a turn, so it is refused here. */
const headlessOf = (name: string): HeadlessRun => {
  const run = agentNamed(name).headless;
  if (run === null) throw new ConflictError(`${name} has no headless runs yet, so it cannot run a turn: start it as an interactive session`);
  return run;
};

const noLogin = (agent: AgentProvider) => new CauseError(Cause.enum.login_missing, `no ${agent.name} login: connect your ${agent.login.provider} login first`, agent.binary);

/** The default runner: the machine's provider sandbox, reached through its own connection. */
const providerRunner = (d: AgentDeps) => (user: string, machine: MachineRow): Runner => {
  const sandbox = adapterOf(d.db, d.session, user, machine);
  return sandboxRunner(sandbox, () => runningSandbox(d.db, d.session, sandbox, user, machine));
};

export function createAgent(d: AgentDeps) {
  const { db, session: deps, timing } = d;
  const runnerFor = d.runnerFor ?? providerRunner(d);
  /** The pump of each turn that is running in this process. A turn has at most one. */
  const pumps = new Map<string, Promise<void>>();

  /** Starts a session on a machine. Its conversation begins with its first turn. `all` is refused on a device: a device is not isolated. */
  function create(user: string, machineName: string, options: { agent?: string; repo?: string; bundle?: { base_sha: string; bytes: Uint8Array }; patch?: Uint8Array; model?: string; policy?: PermissionMode }) {
    const machine = machineNamed(db, user, machineName);
    const agent = agentNamed(options.agent ?? deps.defaultAgent);
    if (agent.headless === null) throw new ConflictError(`${agent.name} has no headless runs yet, so it cannot run a turn: start it as an interactive session`);
    const model = options.model ?? agent.models[0]?.id;
    if (model === undefined || !agent.models.some((m) => m.id === model)) throw new ConflictError(`${options.model ?? "no model"} is not a model ${agent.name} runs`);
    const policy = options.policy ?? PermissionMode.enum.ask;
    if (policy === PermissionMode.enum.all && machine.provider === ProviderName.enum.device) {
      throw new ConflictError(`--permissions ${PermissionMode.enum.all} is refused on a device: a device is not isolated. Use --permissions ${PermissionMode.enum.ask} or ${PermissionMode.enum.edits}.`);
    }
    const id = randomUUID();
    db.transaction(() => {
      addAgentSession(db, user, machine.id, id, agent.name, options.repo ?? null, model, policy);
      if (options.bundle) setSessionBundle(db, user, id, options.bundle.base_sha, options.bundle.bytes);
      if (options.patch) setSessionPatch(db, user, id, options.patch);
    });
    const { name, kind, state } = machineView(machine);
    return { id, machine: { name, kind, state }, model, models: agent.models };
  }

  /**
   * A session the server holds, by its id: the model its next turn runs and every model its agent runs (ACP session/load). An ended session is
   * refused, as its turns are. A session with no stored model runs the agent's first, as `create` does.
   */
  function get(user: string, sessionId: string): { id: string; model: string; models: readonly { id: string; name: string }[] } {
    const session = sessionById(db, user, sessionId);
    if (session.ended_at !== null) throw new ConflictError("this session has ended: start a new one");
    const agent = agentNamed(session.agent);
    return { id: session.id, model: session.model ?? agent.models[0]!.id, models: agent.models };
  }

  /**
   * Chooses the model the session's next turn runs (ACP session/set_model). A turn already running keeps the model it started on: its command
   * was built when it started. Refused: an id the session's agent does not run, and a session that has ended.
   */
  function setModel(user: string, sessionId: string, model: string): void {
    const session = sessionById(db, user, sessionId);
    if (session.ended_at !== null) throw new ConflictError("this session has ended: start a new one");
    const agent = agentNamed(session.agent);
    if (!agent.models.some((m) => m.id === model)) throw new ModelRefusedError(`${model} is not a model ${agent.name} runs`);
    setSessionModel(db, user, sessionId, model);
  }

  /** Queues one turn. One running turn per session; a second is a conflict (src/storage/store.ts addTurn). The pump starts in the background. */
  function startTurn(user: string, sessionId: string, text: string): { turn: string; state: TurnState } {
    const session = sessionById(db, user, sessionId);
    if (session.ended_at !== null) throw new ConflictError("this session has ended: start a new one");
    const agent = agentNamed(session.agent);
    if (!loginFor(db, deps.secret, user, agent)) throw noLogin(agent);
    const turn = randomUUID();
    addTurn(db, user, sessionId, turn, text);
    pump(user, turn);
    return { turn, state: TurnState.enum.running };
  }

  /**
   * Stops the session's running turn: its process group is killed, and the cancel is stored so the stream ends with it. Returns once the
   * turn's pump has stopped, so nothing of the turn touches the store after this.
   */
  async function cancel(user: string, sessionId: string): Promise<void> {
    const turn = runningTurnOf(db, user, sessionId);
    if (turn === null) return;
    recordTurn(db, user, turn, [{ kind: EventKind.enum.turn_end, reason: StopReason.enum.cancelled }], turn.read_offset, TurnState.enum.cancelled);
    if (turn.sandbox !== null && turn.pid !== null) {
      const session = sessionById(db, user, sessionId);
      // Best effort: a provider that cannot reach the process now leaves it running, but its output is no longer stored.
      await runnerFor(user, machineById(db, user, session.machine_id)).kill(turn.sandbox, turn.pid).catch(() => undefined);
    }
    await pumps.get(turn.id);
  }

  /**
   * Answers a tool call the hook is holding. The answer is written into the sandbox, where the hook reads it. A request this turn did
   * not store is a not-found, and no running turn is a conflict. An answer that comes after the hook has denied on its timeout is written and
   * never read.
   */
  async function answer(user: string, sessionId: string, request: string, decision: Decision): Promise<void> {
    const turn = runningTurnOf(db, user, sessionId);
    if (turn === null || turn.sandbox === null) throw new ConflictError("no turn of this session is running");
    if (!approvalRequested(db, user, turn.id, request)) throw new NotFoundError(`no approval request ${request} in this turn`);
    const session = sessionById(db, user, sessionId);
    await runnerFor(user, machineById(db, user, session.machine_id)).run(turn.sandbox, answerCommand(request, decision));
  }

  /**
   * What would stop a session on this machine from starting (`acp --check`): the login, the sandbox (started if none runs, as a first turn
   * would), and the agent in it. No prompt is sent. A device has no runner yet, so it is refused rather than reported as ready.
   */
  async function check(user: string, machineName: string, agentName?: string): Promise<{ machine: { name: string; kind: string; state: string }; findings: Finding[] }> {
    const machine = machineNamed(db, user, machineName);
    if (machine.provider === ProviderName.enum.device) throw new ConflictError("checking a device arrives with devices");
    const agent = agentNamed(agentName ?? deps.defaultAgent);
    const findings: Finding[] = [];
    if (!loginFor(db, deps.secret, user, agent)) findings.push({ cause: Cause.enum.login_missing, detail: machine.name, agent: agent.binary });
    try {
      const runner = runnerFor(user, machine);
      const sandbox = await runner.ensure();
      const installed = await runner.run(sandbox, `command -v ${agent.binary} >/dev/null 2>&1 && echo yes || echo no`);
      if (installed.trim() !== "yes") findings.push({ cause: Cause.enum.agent_missing, detail: machine.name, agent: agent.binary });
    } catch (err) {
      if (err instanceof SandboxGoneError) findings.push({ cause: Cause.enum.sandbox_gone, detail: machine.name });
      else if (err instanceof ProviderTimeoutError) findings.push({ cause: Cause.enum.provider_down, detail: messageOf(err) });
      else throw err;
    }
    // Read again: starting the sandbox has changed the machine's state.
    const { name, kind, state } = machineView(machineNamed(db, user, machineName));
    return { machine: { name, kind, state }, findings };
  }

  /** Ends the session: its running turn is cancelled, and its login is read back (src/session/interactive.ts). */
  async function end(user: string, sessionId: string): Promise<void> {
    await cancel(user, sessionId);
    const session = sessionById(db, user, sessionId);
    const machine = machineById(db, user, session.machine_id);
    await endAgentSession(db, deps, user, machine.name, sessionId);
    markSessionEnded(db, user, sessionId);
  }

  /**
   * The events of a session after `after`, oldest first, until no turn of it runs. A stream that was cut off passes its last id and gets the
   * rest, with no gap and no repeat, because every event is stored before it is read here. A turn left running by a restart is picked up again.
   * With `turn`, only that turn's events, until it ends: a prompt follows its own turn, never the end of an earlier one.
   */
  async function* events(user: string, sessionId: string, after: number, closed: () => boolean, turn?: string): AsyncGenerator<StoredEvent> {
    sessionById(db, user, sessionId);
    const running = runningTurnOf(db, user, sessionId);
    if (running) pump(user, running.id);
    let cursor = after;
    for (;;) {
      const live = turn === undefined ? runningTurnOf(db, user, sessionId) !== null : !stopped(user, turn);
      for (const event of eventsAfter(db, user, sessionId, cursor, turn)) {
        cursor = event.id;
        yield event;
      }
      if (!live || closed()) return;
      await sleep(timing.streamMs);
    }
  }

  /**
   * Starts a pump for every turn a restart left running, so a turn goes on, and stores its events, without waiting for a client to open its
   * stream. The server calls it once at boot; a stream opened later finds the pump already there.
   */
  function resume(): void {
    for (const turn of runningTurns(db)) pump(turn.user_id, turn.id);
  }

  // --- The pump ---

  function pump(user: string, turn: string): void {
    if (pumps.has(turn)) return;
    const run = drive(user, turn)
      .catch((err: unknown) => fail(user, turn, ErrorCode.enum.turn_failed, messageOf(err)))
      // A pump has no caller to report to, and an unhandled rejection would end the process: a failure to store is logged instead.
      .catch((err: unknown) => console.error(`agent turn ${turn}: ${messageOf(err)}`))
      .finally(() => pumps.delete(turn));
    pumps.set(turn, run);
  }

  const stopped = (user: string, turn: string) => turnById(db, user, turn).state !== TurnState.enum.running;

  /** A failure is stored as an error event, and the turn ends failed. The stream shows it; a later turn may run. */
  function fail(user: string, turn: string, code: string, message: string): void {
    const row = turnById(db, user, turn);
    recordTurn(db, user, row, [{ kind: EventKind.enum.error, code, message }], row.read_offset, TurnState.enum.failed);
  }

  /** Stores a status line the stream shows, without moving the offset. */
  const note = (user: string, turn: string, status: string) => {
    const row = turnById(db, user, turn);
    recordTurn(db, user, row, [{ kind: EventKind.enum.status, status }], row.read_offset);
  };

  /**
   * Calls `call` until it answers. A provider timeout is waited out: the turn keeps running, the wait grows to the cap, and after
   * `providerRetries` failed calls in a row the stream is told the provider is unreachable. Any other error is thrown. Returns undefined
   * when the turn is no longer running.
   */
  async function ride<T>(user: string, turn: string, call: () => Promise<T>): Promise<T | undefined> {
    let retries = 0;
    let unreachable = false;
    let wait = timing.pollMs;
    for (;;) {
      if (stopped(user, turn)) return undefined;
      try {
        const value = await call();
        if (unreachable) note(user, turn, RunStatus.enum.provider_back);
        return value;
      } catch (err) {
        if (!(err instanceof ProviderTimeoutError)) throw err;
        retries += 1;
        if (retries === timing.providerRetries) {
          unreachable = true;
          note(user, turn, RunStatus.enum.provider_unreachable);
        }
        await sleep(wait);
        wait = Math.min(timing.pollMaxMs, wait * timing.pollGrowth);
      }
    }
  }

  async function drive(user: string, id: string): Promise<void> {
    const first = turnById(db, user, id);
    if (first.state !== TurnState.enum.running) return;
    const session = sessionById(db, user, first.session);
    const machine = machineById(db, user, session.machine_id);
    const runner = runnerFor(user, machine);
    /** The sandbox the turn runs in, once it is known, and the login placed for it. The login is read back after the turn, however it ended. */
    let sandbox: string | undefined;
    let placedLogin: Login | undefined;
    try {
      let started = first.pid !== null && first.sandbox !== null && first.log_path !== null
        ? { sandbox: first.sandbox, pid: first.pid, logPath: first.log_path }
        : undefined;
      if (started === undefined) {
        const placed = await ride(user, id, () => place(user, first, session, machine, runner));
        if (placed === undefined) return;
        placedLogin = placed.login;
        // Not ridden: a start that timed out may already have run, and a second start would run the turn twice.
        const process = await runner.start(placed.sandbox, placed.command, id);
        started = { sandbox: placed.sandbox, ...process };
        setTurnStarted(db, user, id, started);
        sandbox = started.sandbox;
        // A cancel that came while the process was starting found no process to kill, so the new one is stopped here.
        if (stopped(user, id)) {
          await runner.kill(started.sandbox, started.pid).catch(() => undefined);
          return;
        }
      }
      sandbox = started.sandbox;
      await follow(user, id, runner, started, session.policy, headlessOf(session.agent));
    } catch (err) {
      if (err instanceof SandboxGoneError) {
        // The provider removed the sandbox: the session's files went with it, so the turn fails and the machine forgets the sandbox.
        sandbox = undefined;
        clearMachineSandbox(db, user, machine.name);
        return fail(user, id, ErrorCode.enum.sandbox_gone, `the sandbox of ${machine.name} is gone; start a new session`);
      }
      throw err;
    } finally {
      if (sandbox !== undefined) await keepTurnLogin(user, session, machine, runner, sandbox, placedLogin);
    }
  }

  /**
   * Stores the login the harness refreshed in the sandbox during the turn (src/agents/login.ts). It runs after every turn, so the stored copy
   * keeps up with the sandbox, and a machine that is replaced later is handed the current token. A turn resumed after a restart has no placed
   * login, so the stored one is compared. It never fails the turn: a failed read-back keeps the stored login and is logged.
   */
  async function keepTurnLogin(user: string, session: AgentSessionRow, machine: MachineRow, runner: Runner, sandbox: string, placed: Login | undefined): Promise<void> {
    try {
      const agent = agentNamed(session.agent);
      const login = placed ?? loginFor(db, deps.secret, user, agent);
      if (login) await keepRefreshedLogin(db, deps.secret, login, user, agent, sessionDir(agent.dir, session.id), (command) => runner.run(sandbox, command));
    } catch (err) {
      console.error(`agent turn ${session.id}: login read-back: ${messageOf(err)}`);
    }
    // A login the turn refreshed reaches the ADE's agents on the machine too (src/ades/logins.ts).
    await keepAdeLogins(
      db, deps.secret, user, machine,
      (command) => runner.run(sandbox, command),
      runner.runAsRoot ? (command) => runner.runAsRoot!(sandbox, command) : undefined,
    );
  }

  /** Everything before the process starts: the sandbox, the workspace, the login, the plan's files, and the prompt file. */
  async function place(user: string, turn: TurnRow, session: AgentSessionRow, machine: MachineRow, runner: Runner) {
    const agent = agentNamed(session.agent);
    // A login that is near its expiry is refreshed before this turn takes its copy (src/agents/login.ts freshenLogins).
    await freshenLogins(db, deps.secret, user, [agent]);
    if (!loginFor(db, deps.secret, user, agent)) throw noLogin(agent);
    const headless = headlessOf(agent.name);
    if (session.model === null) throw new ConflictError("this session has no model");
    // The box's tools are decided before the box starts. A tool the person has not connected is left out, and the turn's stream says so.
    const { entry: tools, unconnected, withheldNotice } = await boxToolsReport({ db, router: deps.tools.router, settings: deps.tools.composio, user, machine, agentTakesTools: agent.mcpFile !== undefined, agentLabel: agent.label });
    if (unconnected.length > 0) note(user, turn.id, unconnectedNotice(unconnected));
    if (withheldNotice !== null) note(user, turn.id, withheldNotice);
    const sandbox = await runner.ensure();
    // A login an ADE's agent refreshed on the machine is stored before this turn's copy is made, so the turn gets the live one (src/ades/logins.ts).
    await keepAdeLogins(
      db, deps.secret, user, machine,
      (command) => runner.run(sandbox, command),
      runner.runAsRoot ? (command) => runner.runAsRoot!(sandbox, command) : undefined,
    );
    const login = loginFor(db, deps.secret, user, agent);
    if (!login) throw noLogin(agent);
    const dir = sessionDir(agent.dir, session.id);
    const plan = await planLaunch(db, { tools: { env: deps.tools.env }, secret: deps.secret }, { user, machine: machine.id, session: session.id, agent: agent.name, model: session.model, config_dir: dir }, tools);
    const promptName = `prompt-${turn.id}.txt`;
    const allowed = headless.allowedWithoutAsking(session.policy);
    const asks = allowed !== null;
    // The connector values go into the session's env file, as an interactive session's do (src/session/interactive.ts).
    const bundle = sessionBundle(db, user, session.id);
    // A bundle is uploaded once: the sandbox keeps it, so a later turn finds it there and sends nothing.
    if (bundle && (await runner.run(sandbox, `test -f ${bundlePath(session.id)} && echo yes || echo no`)).trim() !== "yes") {
      for (const command of bundleUpload(session.id, Buffer.from(bundle.bundle).toString("base64"))) await runner.run(sandbox, command);
    }
    // The patch of uncommitted changes is uploaded once too, then applied once to the working directory (src/session/workspace.ts).
    const patch = sessionPatch(db, user, session.id);
    if (patch && (await runner.run(sandbox, `test -f ${patchPath(session.id)} && echo yes || echo no`)).trim() !== "yes") {
      for (const command of patchUpload(session.id, Buffer.from(patch).toString("base64"))) await runner.run(sandbox, command);
    }
    const placement = [
      bundle ? bundleWorkspaceCommand(session.id, bundle.base_sha) : workspaceCommand(session.id, session.repo),
      ...(patch ? [patchApplyCommand(session.id)] : []),
      placeFile(sessionRoot(session.id), ENV_FILE, envFile(plan)), seedCommand(agent.templates, dir), placeFiles(plan.files), ...plan.configFiles.map((file) => placeFile(dir, file.name, file.content)), placeFile(dir, promptName, turn.prompt),
      ...(asks ? [placeApprovals(turn.id)] : []),
    ].join(" && ");
    // The login goes in through the provider's file API where it has one, else by a command (src/agents/login.ts placeLoginFile).
    await placeLoginFile(runner, sandbox, agent, login, sessionDirPath(agent.dir, session.id));
    await runner.run(sandbox, placement);
    // The system files go in as root, best effort: a sandbox without root keeps running a turn without them (interactive launches report it).
    if (plan.systemFiles.length > 0) await runner.runAsRoot?.(sandbox, placeFiles(plan.systemFiles)).catch(() => undefined);
    // The config dir is saved before HOME moves to the session's home; the prompt file is read from it under that name.
    const resume = hasStartedTurn(db, user, session.id, turn.id);
    const launch = agent.command(plan.spec, {
      mode: "headless", promptFile: `${CONFIG_DIR_WORD}/${promptName}`, harnessSession: { id: session.id, resume }, configDir: CONFIG_DIR_WORD,
      policy: session.policy,
      // the agent's timeout is the deadline plus a grace: the hook denies on its own deadline, which is whole seconds, and never loses to
      // the agent's kill of a hook, whose outcome is not a deny.
      approval: allowed !== null ? { command: hookCommand(allowed, turn.id, timing.approvalSeconds), timeoutSeconds: timing.approvalSeconds + timing.approvalGraceSeconds } : null,
    });
    const command = [`export AGENT_CONFIG_DIR=${dir}`, `cd ${sessionWorkdir(session.id)}`, `. ${sessionRoot(session.id)}/${ENV_FILE}`, `export HOME=${sessionHome(session.id)}`, launch].join(" && ");
    return { sandbox, command, login };
  }

  /**
   * Reads the process's log from the stored offset until the turn ends. Each complete line is normalized, and its events are stored with the
   * new offset. A partial last line waits in memory for its end. The loop waits longer while the log is quiet, up to the cap.
   */
  /**
   * The approval requests the hook wrote to the turn's mailbox since `from`, as events, and the offset past their last complete line.
   * A line that is not a request is passed over, as a line of the log is.
   */
  async function mailbox(user: string, id: string, runner: Runner, proc: { sandbox: string; pid: string }, from: number, headless: HeadlessRun): Promise<{ events: NewEvent[]; next: number } | undefined> {
    const box = await ride(user, id, () => runner.poll(proc.sandbox, proc.pid, mailboxOf(id), from));
    if (box === undefined) return undefined;
    const end = box.chunk.lastIndexOf(NEWLINE) + 1;
    const events = box.chunk.subarray(0, end).toString("utf8").split(NEWLINE).flatMap((text): NewEvent[] => {
      const line = MailboxLine.safeParse(parseJson(text));
      if (!line.success) return [];
      return [{ kind: EventKind.enum.approval_request, request: line.data.id, tool: line.data.tool, tool_kind: headless.toolKind(line.data.tool), input: line.data.input }];
    });
    return { events, next: from + end };
  }

  async function follow(user: string, id: string, runner: Runner, proc: { sandbox: string; pid: string; logPath: string }, policy: PermissionMode, headless: HeadlessRun): Promise<void> {
    const normalize = headless.normalizer();
    const approvals = headless.allowedWithoutAsking(policy) !== null;
    /** The end of the mailbox's last complete line whose request is stored. */
    let approvalsRead = turnById(db, user, id).approval_offset;
    /** The end of the last complete line whose events are stored: the offset a resumed pump starts from. */
    let stored = turnById(db, user, id).read_offset;
    /** The bytes of the log read so far. It runs ahead of `stored` by the partial line in `carry`. */
    let read = stored;
    let carry = Buffer.alloc(0);
    let wait = timing.pollMs;
    /** Whether an error has been stored for this turn, by an earlier poll or this one. */
    let told = false;
    for (;;) {
      const poll = await ride(user, id, () => runner.poll(proc.sandbox, proc.pid, proc.logPath, read));
      if (poll === undefined) return;
      read += poll.chunk.length;
      const bytes = Buffer.concat([carry, poll.chunk]);
      const cut = bytes.lastIndexOf(NEWLINE);
      const complete = cut === -1 ? bytes.subarray(0, 0) : bytes.subarray(0, cut + 1);
      carry = bytes.subarray(complete.length);
      const events: NewEvent[] = complete.toString("utf8").split(NEWLINE).flatMap((line) => (line === "" ? [] : normalize(line)));
      const next = stored + complete.length;
      const ended = events.some((e) => e.kind === EventKind.enum.turn_end);
      told ||= events.some((e) => e.kind === EventKind.enum.error);

      if (!poll.alive) {
        // The process has exited, and this poll holds all its output: the last line may have no newline, so the carry is read as a line too.
        const rest = carry.toString("utf8");
        const finishing = [...events, ...(rest === "" ? [] : normalize(rest))];
        const done = finishing.some((e) => e.kind === EventKind.enum.turn_end);
        // A turn that ended with an error already stored says why; only a silent end gets the exited error.
        const exited: NewEvent[] = done || told || finishing.some((e) => e.kind === EventKind.enum.error)
          ? []
          : [{ kind: EventKind.enum.error, code: ErrorCode.enum.exited, message: "the turn's process ended without a result" }];
        recordTurn(db, user, turnById(db, user, id), [...finishing, ...exited], read, done ? TurnState.enum.done : TurnState.enum.failed);
        return;
      }
      if (ended) {
        recordTurn(db, user, turnById(db, user, id), events, next, TurnState.enum.done);
        // The turn has its result, so its process has nothing left to say. Stop it so it does not linger; best effort, as in cancel.
        await runner.kill(proc.sandbox, proc.pid).catch(() => undefined);
        return;
      }
      recordTurn(db, user, turnById(db, user, id), events, next);
      stored = next;
      const quiet = events.length === 0 && poll.chunk.length === 0;
      // A tool call waiting for the client leaves the log quiet, so the mailbox is read then.
      if (approvals && quiet) {
        const box = await mailbox(user, id, runner, proc, approvalsRead, headless);
        if (box === undefined) return;
        recordMailbox(db, user, turnById(db, user, id), box.events, box.next);
        approvalsRead = box.next;
      }
      wait = quiet ? Math.min(timing.pollMaxMs, wait * timing.pollGrowth) : timing.pollMs;
      if (quiet) await sleep(wait);
    }
  }

  return { create, get, setModel, startTurn, cancel, end, events, answer, check, resume };
}

export type Agent = ReturnType<typeof createAgent>;
