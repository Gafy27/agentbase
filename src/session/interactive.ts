// An interactive agent session on one of the user's machines. The server places the agent's login in the machine's sandbox
// through the provider adapter, then returns the command the CLI runs there. The login is never in the response, so the CLI never holds it.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { freshenLogins, keepRefreshedLogin, loginFor, placeLoginFile } from "../agents/login.ts";
import { keepAdeLogins, syncAdeLogins } from "../ades/logins.ts";
import { messageOf } from "../acp/core/protocol.ts";
import { CONFIG_DIR_WORD, sessionDir, sessionDirPath, sessionHome, sessionRoot, sessionWorkdir } from "../agents/paths.ts";
import { seedCommand } from "../agents/seed.ts";
import { agentNamed } from "../agents/registry.ts";
import { runtimeConfig } from "../runtime.ts";
import { workspaceCommand } from "./workspace.ts";
import { open } from "../credentials/vault.ts";
import { quote } from "../sandbox/adapter.ts";
import { DEFAULT_CONNECTION, ProviderName, type KeyedProvider, type Provider } from "../sandbox/record.ts";
import type { BuildLock } from "../sandbox/provision.ts";
import type { MachineRow } from "../storage/entities.ts";
import { addAgentSession, clearMachineSandbox, connectionKey, ConflictError, destroyMachine, getAgentSession, getMachine, listAgentSessions, listMachines, listSandboxMachines, reviveMachine, runningTurnOf, setMachinePaused, setMachineRunning, type Db } from "../storage/store.ts";
import { SandboxGoneError, type Adapters, type SandboxAdapter } from "../ports.ts";
import { AttachKind } from "../sandbox/attach.ts";
import { holdMachine } from "./hold.ts";
import { envFile, placeFiles, planLaunch } from "./launch.ts";
import { placeFile } from "../agents/files.ts";
import { boxToolsReport, unconnectedNotice, type ComposioSettings } from "../composio/box.ts";
import type { ToolRouter } from "../composio/port.ts";

/** The file, in the session's folder, that holds the connector environment. It is sourced in the session's shell. */
export const ENV_FILE = "env.sh";

/** What a session reads from the control plane for its tools: the connector env, the Composio router (null without a key) and its settings. */
export interface ToolsDeps { env: Record<string, unknown>; router: ToolRouter | null; composio: ComposioSettings }

export interface SessionDeps {
  /** The key that seals the user's secrets (VaultKey). */
  secret: Buffer;
  tools: ToolsDeps;
  /** The provider adapters, built from a key opened for one call. */
  sandbox: Adapters["sandbox"];
  /** The agent a session runs when it names none (src/agents/registry.ts). */
  defaultAgent: string;
  /** Serialises the base-image build between sessions that start at once (src/sandbox/provision.ts). */
  buildLock: BuildLock;
  /** How long a machine list keeps the states it read from the providers (config `timeouts.machineSyncSeconds`). Unset: the default. */
  machineSyncMs?: number;
  /** Releases the T3 relays of a sandbox that was paused, so they stop reaching it (src/ades/t3/relay). Unset: nothing to release. */
  sleepRelays?: (sandboxId: string) => void;
}

/** What a session is started with: its agent and model, the repo a new session works in, or the id of the session to resume. */
export interface StartOptions {
  agent?: string;
  model?: string;
  repo?: string;
  resume?: string;
}

/** A device machine has no sandbox provider: its sessions would go through its daemon, which is not wired to sessions yet. */
function sandboxProviderOf(provider: Provider): KeyedProvider {
  if (provider === "device") throw new ConflictError("a device machine runs no sandbox yet: its sessions are not wired to the daemon");
  return provider;
}

export const SessionStart = z.object({
  command: z.string(), sandboxId: z.string(), provider: ProviderName, notices: z.array(z.string()), session: z.string(), attach: AttachKind.nullable(),
});
export type SessionStart = z.infer<typeof SessionStart>;

/** The provider adapter of a machine, built from the key of its connection. A device machine has none. */
export function adapterOf(db: Db, deps: SessionDeps, user: string, machine: MachineRow): SandboxAdapter {
  const provider = sandboxProviderOf(machine.provider);
  const sealed = connectionKey(db, user, provider, machine.connection ?? DEFAULT_CONNECTION);
  if (!sealed) throw new ConflictError(`no ${provider} connection for sandbox ${machine.name}`);
  return deps.sandbox(provider, open(deps.secret, sealed));
}

/** The running sandbox of a session's machine, the provider it is on, and the adapter that reaches it. A session not on this machine is not found. */
export function sessionSandbox(db: Db, deps: SessionDeps, user: string, name: string, session: string): { provider: KeyedProvider; sandbox: SandboxAdapter; sandboxId: string } {
  const machine = getMachine(db, user, name);
  const provider = sandboxProviderOf(machine.provider);
  const sandbox = adapterOf(db, deps, user, machine);
  getAgentSession(db, user, machine.id, session);
  if (machine.state !== "running" || machine.provider_sandbox_id === null) throw new SandboxGoneError(`the sandbox of ${name} is not running: start a session`);
  return { provider, sandbox, sandboxId: machine.provider_sandbox_id };
}

/**
 * A new sandbox for a machine: the base image is built first when the connection has none (the adapter does nothing for a spec with its
 * own image), then the sandbox is created and recorded as the machine's running sandbox.
 */
async function newSandbox(db: Db, deps: SessionDeps, sandbox: SandboxAdapter, user: string, machine: MachineRow): Promise<string> {
  await sandbox.ensureImage?.({ image: machine.image, cpu: machine.cpu, memory_gib: machine.memory_gib }, deps.buildLock, () => undefined);
  const id = await sandbox.create({ cpu: machine.cpu, memory_gib: machine.memory_gib, image: machine.image }, machine.id);
  setMachineRunning(db, user, machine.name, id);
  // The user's stored agent logins go into the new sandbox at once, so the agents the T3 service starts are signed in before any session
  // or pairing runs (src/ades/logins.ts). A failure does not stop the start: the next session, turn or pairing syncs again.
  await syncAdeLogins(db, deps.secret, user, (command) => sandbox.run(id, command))
    .catch((err) => console.error(`machine ${machine.name}: agent logins not copied at start: ${messageOf(err)}`));
  return id;
}

/**
 * The sandbox a machine runs in: its recorded one when it is running; its own paused one, started again, when it is paused (a pause keeps
 * the disk, and the ADEs and logins on it); else a new one (newSandbox). A paused sandbox the provider no longer has is forgotten first.
 */
export async function runningSandbox(db: Db, deps: SessionDeps, sandbox: SandboxAdapter, user: string, machine: MachineRow): Promise<string> {
  if (machine.state === "running" && machine.provider_sandbox_id !== null) return machine.provider_sandbox_id;
  if (machine.state === "paused" && machine.provider_sandbox_id !== null) {
    try {
      await sandbox.resume(machine.provider_sandbox_id);
      setMachineRunning(db, user, machine.name, machine.provider_sandbox_id);
      return machine.provider_sandbox_id;
    } catch (err) {
      if (!(err instanceof SandboxGoneError)) throw err;
      clearMachineSandbox(db, user, machine.name);
    }
  }
  return newSandbox(db, deps, sandbox, user, machine);
}

/** How long a user's machine states are kept before the providers are asked again. The desktop app polls the list every few seconds. */
const syncMs = (deps: SessionDeps): number => deps.machineSyncMs ?? runtimeConfig().timeouts.machineSyncSeconds * MS_PER_SECOND;
const MS_PER_SECOND = 1000;
const lastSync = new Map<string, number>();

/**
 * Brings each machine's recorded state in line with what its provider reports: a sandbox the provider paused (E2B pauses on timeout) is
 * marked paused, and a paused one the provider runs again is marked running. A sandbox the provider does not list is left as it is: a
 * provider may leave paused sandboxes out of its listing, and a missing sandbox is found when it is used (SandboxGoneError). A provider
 * that does not answer leaves its machines as they are. At most one provider listing per connection every syncMs, per user.
 */
export async function syncMachineStates(db: Db, deps: SessionDeps, user: string, now = Date.now()): Promise<void> {
  if ((lastSync.get(user) ?? 0) + syncMs(deps) > now) return;
  lastSync.set(user, now);
  // A destroyed machine is checked too: a destroy the provider did not carry out leaves its sandbox running, and it is revived below.
  const tracked = listSandboxMachines(db, user).filter((m) => m.provider !== ProviderName.enum.device);
  const groups = new Map<string, MachineRow[]>();
  for (const m of tracked) {
    const key = `${m.provider}\u0000${m.connection ?? DEFAULT_CONNECTION}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  for (const machines of groups.values()) {
    let listing: { id: string; state?: "running" | "paused" }[];
    try {
      listing = await adapterOf(db, deps, user, machines[0]!).list();
    } catch {
      continue; // the provider did not answer, or no key is held: the recorded states stand
    }
    for (const m of machines) {
      const found = listing.find((s) => s.id === m.provider_sandbox_id);
      if (m.state === "destroyed") {
        if (found?.state === "running" || found?.state === "paused") reviveMachine(db, user, m.id, found.state);
        continue;
      }
      if (found?.state === "paused" && m.state === "running") {
        setMachinePaused(db, user, m.name);
        deps.sleepRelays?.(found.id);
      }
      else if (found?.state === "running" && m.state === "paused") setMachineRunning(db, user, m.name, found.id);
    }
  }
}

/**
 * Pauses a machine's sandbox at its provider. Its disk and processes are kept, and a resume or a new turn starts the same sandbox. A
 * machine with a turn running is not paused: the turn would lose its sandbox. A device has no sandbox to pause.
 */
export async function pauseMachine(db: Db, deps: SessionDeps, user: string, name: string): Promise<void> {
  const machine = getMachine(db, user, name);
  if (machine.provider === ProviderName.enum.device) throw new ConflictError(`${name} is a device: it has no sandbox to pause`);
  if (machine.state !== "running" || machine.provider_sandbox_id === null) return;
  for (const session of listAgentSessions(db, user, machine.id)) {
    if (runningTurnOf(db, user, session.id)) throw new ConflictError(`a turn is running on ${name}: stop it before pausing`);
  }
  await adapterOf(db, deps, user, machine).suspend(machine.provider_sandbox_id);
  setMachinePaused(db, user, name);
  deps.sleepRelays?.(machine.provider_sandbox_id);
}

/**
 * Deletes a machine: its sandbox is destroyed at its provider, then the machine is marked destroyed. A destroy the provider refuses throws
 * and the machine stays live, so the delete can be run again. A machine with no sandbox (never started) has nothing to destroy there.
 */
export async function deleteMachine(db: Db, deps: SessionDeps, user: string, name: string): Promise<void> {
  const machine = getMachine(db, user, name);
  await holdMachine(machine.id, async () => {
    // Read again once held: an idle pause or a resume that was under way has ended, and the sandbox id is the one it left.
    const current = getMachine(db, user, name);
    if (current.provider_sandbox_id !== null) await adapterOf(db, deps, user, current).destroy(current.provider_sandbox_id);
    destroyMachine(db, user, name);
  });
}

/**
 * Resumes a paused machine: its own sandbox is started again. When the provider no longer has that sandbox, it is forgotten and a new one
 * is created, as a session start does. A device has no sandbox to resume.
 */
export async function resumeMachine(db: Db, deps: SessionDeps, user: string, name: string): Promise<void> {
  const first = getMachine(db, user, name);
  if (first.provider === ProviderName.enum.device) throw new ConflictError(`${name} is a device: it has no sandbox to resume`);
  await holdMachine(first.id, async () => {
    // Read again once held: an idle pause that was under way has ended, and the machine shows it.
    const machine = getMachine(db, user, name);
    if (machine.state === "running" && machine.provider_sandbox_id !== null) return;
    // A paused machine gets its own sandbox back, and one with none (never started, or forgotten) a new one (runningSandbox).
    await runningSandbox(db, deps, adapterOf(db, deps, user, machine), user, machine);
  });
}

/**
 * Starts a session on the named machine, on any provider and any agent. A machine that is not running is started here (runningSandbox).
 * A new session gets its own conversation, config dir and working directory (a git worktree of `repo` when one is named). A resumed session
 * (`resume`, its id) gets its agent, working directory and conversation back. The returned command runs in a tmux session on the sandbox;
 * the attach path that runs it is provider-specific (src/cli/agent-shell.ts).
 */
export async function startAgentSession(db: Db, deps: SessionDeps, user: string, name: string, options: StartOptions = {}): Promise<SessionStart> {
  // Held while it starts, so the idle check does not pause the machine under it (src/session/hold.ts).
  return holdMachine(getMachine(db, user, name).id, () => startHeld(db, deps, user, name, options));
}

async function startHeld(db: Db, deps: SessionDeps, user: string, name: string, options: StartOptions): Promise<SessionStart> {
  const machine = getMachine(db, user, name);
  if (options.resume !== undefined && options.repo !== undefined) throw new ConflictError("a repo is set when a session starts, not when it resumes");
  const old = options.resume !== undefined ? getAgentSession(db, user, machine.id, options.resume) : null;
  const agent = agentNamed(old?.agent ?? options.agent ?? deps.defaultAgent);
  const chosen = options.model ?? agent.models[0]?.id;
  if (chosen === undefined || !agent.models.some((m) => m.id === chosen)) throw new ConflictError(`${options.model ?? "no model"} is not a model ${agent.name} runs`);
  // A login that is near its expiry is refreshed before this session takes its copy (src/agents/login.ts freshenLogins).
  await freshenLogins(db, deps.secret, user, [agent]);
  const login = loginFor(db, deps.secret, user, agent);
  if (!login) throw new ConflictError(`no ${agent.name} login: run login ${agent.name} first`);
  // The box's tools are decided before the box starts. A tool the person has not connected is left out, and the session says so.
  const { entry: tools, unconnected, withheldNotice } = await boxToolsReport({ db, router: deps.tools.router, settings: deps.tools.composio, user, machine, agentTakesTools: agent.mcpFile !== undefined, agentLabel: agent.label });

  const sandbox = adapterOf(db, deps, user, machine);
  // A provider with no terminal path is refused before any sandbox starts, so no session is left running that the CLI cannot attach to.
  if (sandbox.attach === undefined) throw new ConflictError(`${machine.provider} has no terminal path yet (it runs headless only), so ${name} cannot start a terminal session`);
  const sandboxId = await runningSandbox(db, deps, sandbox, user, machine);
  // A login an ADE's agent refreshed on the machine is stored before this session's copy is made (src/ades/logins.ts).
  await keepAdeLogins(
    db, deps.secret, user, machine,
    (command) => sandbox.run(sandboxId, command),
    (command) => sandbox.runAsRoot(sandboxId, command),
  );
  const live = loginFor(db, deps.secret, user, agent) ?? login;

  let session: string;
  let repo: string | null;
  if (old) {
    session = old.id;
    repo = old.repo;
  } else {
    session = randomUUID();
    repo = options.repo ?? null;
    addAgentSession(db, user, machine.id, session, agent.name, repo);
  }
  const dir = sessionDir(agent.dir, session);
  // The plan comes first: its helper files go into the sandbox with the workspace and the login.
  const plan = await planLaunch(db, { tools: { env: deps.tools.env }, secret: deps.secret }, { user, machine: machine.id, session, agent: agent.name, model: chosen, config_dir: dir }, tools);
  if (unconnected.length > 0) plan.notices.push(unconnectedNotice(unconnected));
  if (withheldNotice !== null) plan.notices.push(withheldNotice);
  // The files come before the setup, which seeds the GitHub token with the helpers it runs; the setup comes before the agent starts.
  // The seed goes into the config dir, once: a start later keeps the files the session already has.
  // The connector values go into the session's env file, written here rather than typed into the terminal (ENV_FILE).
  const placement = [
    workspaceCommand(session, repo), placeFile(sessionRoot(session), ENV_FILE, envFile(plan)), seedCommand(agent.templates, dir),
    placeFiles(plan.files), ...plan.configFiles.map((file) => placeFile(dir, file.name, file.content)),
  ]
    .filter(Boolean)
    .join(" && ");
  let target = sandboxId;
  // The login goes in through the provider's file API where it has one, else by a command (src/agents/login.ts placeLoginFile).
  const place = () => placeLoginFile(sandbox, target, agent, live, sessionDirPath(agent.dir, session));
  try {
    await place();
    await sandbox.run(target, placement);
  } catch (err) {
    if (!(err instanceof SandboxGoneError)) throw err;
    // The provider removed the recorded sandbox (its timeout passed). The record is cleared first, so a failure below does not leave it pointing at a sandbox that is gone.
    clearMachineSandbox(db, user, name);
    // A resumed session's files and conversation were on that sandbox, so they are gone.
    if (old) throw new ConflictError(`the sandbox of ${name} was removed, so this session's conversation is gone: start a new session`);
    target = await newSandbox(db, deps, sandbox, user, machine);
    await place();
    await sandbox.run(target, placement);
  }

  // The system files (git's system config, gh's wrapper) go in as root. Best effort: a sandbox without root still launches, and the notice says what it lacks.
  if (plan.systemFiles.length > 0) {
    try {
      await sandbox.runAsRoot(target, placeFiles(plan.systemFiles));
    } catch (err) {
      plan.notices.push(`system files not placed, so plain shells in the sandbox may not see the connections: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // The config dir and the work dir are written with the sandbox's own HOME, so they are set before HOME moves to the session's home.
  // After that, the agent reads its config through its config-dir variable, which the shell set above.
  const launch = agent.command(plan.spec, { mode: "interactive", harnessSession: { id: session, resume: old !== null }, configDir: CONFIG_DIR_WORD });
  // The agent runs in a tmux session on the sandbox, so it keeps running when the ssh connection drops. A reconnect runs this same
  // command: `new-session -A` attaches to the running session instead of starting another (src/cli/agent-shell.ts).
  const inner = `export AGENT_CONFIG_DIR=${dir} && cd ${sessionWorkdir(session)} && . ${sessionRoot(session)}/${ENV_FILE} && export HOME=${sessionHome(session)} && ${launch}`;
  // `; exit` ends the shell once tmux returns, so the connection closes when the agent finishes or the user detaches.
  return { command: `tmux new-session -A -s ${session} ${quote(inner)}; exit`, sandboxId: target, provider: machine.provider, notices: plan.notices, session, attach: sandbox.attach ?? null };
}

/**
 * Reads the login back when the session ends, so a token the agent refreshed in the sandbox is the one stored (src/agents/login.ts).
 * A read-back that fails keeps the stored login as it was; the session has already ended, so this returns false rather than throwing.
 */
export async function endAgentSession(db: Db, deps: SessionDeps, user: string, name: string, session: string): Promise<boolean> {
  return readBackLogin(db, deps, user, name, session);
}

async function readBackLogin(db: Db, deps: SessionDeps, user: string, name: string, session: string): Promise<boolean> {
  const machine = getMachine(db, user, name);
  // Ending a session that is not on this machine changes nothing: there is no login to read back.
  const row = listAgentSessions(db, user, machine.id).find((s) => s.id === session);
  if (!row) return false;
  const agent = agentNamed(row.agent);
  const login = loginFor(db, deps.secret, user, agent);
  const provider = sandboxProviderOf(machine.provider);
  const sealed = connectionKey(db, user, provider, machine.connection ?? DEFAULT_CONNECTION);
  if (!login || !sealed || machine.provider_sandbox_id === null) return false;
  const sandbox = deps.sandbox(provider, open(deps.secret, sealed));
  const id = machine.provider_sandbox_id;
  const kept = await keepRefreshedLogin(db, deps.secret, login, user, agent, sessionDir(agent.dir, session), (command) => sandbox.run(id, command)).catch(() => false);
  // A login the session refreshed reaches the ADE's agents on the machine too (src/ades/logins.ts).
  await keepAdeLogins(
    db, deps.secret, user, machine,
    (command) => sandbox.run(id, command),
    (command) => sandbox.runAsRoot(id, command),
  );
  return kept;
}
