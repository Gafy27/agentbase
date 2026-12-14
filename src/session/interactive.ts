// An interactive Claude Code session on one of the user's machines (P18.2, D8). The server places the user's login in the machine's
// sandbox through the provider adapter, then returns the command the CLI runs there. The login is never in the response, so the CLI never holds it.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { keepRefreshedLogin, loginFor, placeLogin } from "../claude/login.ts";
import { CONFIG_DIR_WORD, sessionDir, sessionHome, sessionWorkdir } from "../claude/native.ts";
import { seedCommand } from "../harness/claude-seed.ts";
import { workspaceCommand } from "./workspace.ts";
import { harnessAdapters } from "../harness/index.ts";
import { open } from "../credentials/vault.ts";
import { quote } from "../sandbox/adapter.ts";
import { DEFAULT_CONNECTION, ProviderName, type KeyedProvider, type Provider } from "../sandbox/record.ts";
import type { BuildLock } from "../sandbox/provision.ts";
import type { MachineRow } from "../storage/entities.ts";
import { addClaudeSession, clearMachineSandbox, connectionKey, ConflictError, getClaudeSession, getMachine, setMachineRunning, type Db } from "../storage/store.ts";
import { SandboxGoneError, type Adapters, type SandboxAdapter } from "../ports.ts";
import { AttachKind } from "../sandbox/attach.ts";
import { launchCommand, placeFiles, planLaunch, type LaunchConfig } from "./launch.ts";
import { endSession } from "../gateway/sessions.ts";

export interface SessionDeps {
  /** The key that seals the user's secrets (VaultKey). */
  secret: Buffer;
  tools: LaunchConfig["tools"];
  /** The provider adapters, built from a key opened for one call. */
  sandbox: Adapters["sandbox"];
  /** The models this service runs. The first is the default. */
  models: readonly string[];
  /** Serialises the base-image build between sessions that start at once (src/sandbox/provision.ts). */
  buildLock: BuildLock;
}

/** What a session is started with: its model, the repo a new session works in, or the id of the session to resume. */
export interface StartOptions {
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

/** The provider adapter of a machine, built from the key of its connection (P8.1 D5). A device machine has none. */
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
  getClaudeSession(db, user, machine.id, session);
  if (machine.state !== "running" || machine.provider_sandbox_id === null) throw new SandboxGoneError(`the sandbox of ${name} is not running: start a session`);
  return { provider, sandbox, sandboxId: machine.provider_sandbox_id };
}

/**
 * A new sandbox for a machine: the base image is built first when the connection has none (the adapter does nothing for a spec with its
 * own image), then the sandbox is created and recorded as the machine's running sandbox.
 */
async function newSandbox(db: Db, deps: SessionDeps, sandbox: SandboxAdapter, user: string, machine: MachineRow): Promise<string> {
  await sandbox.ensureImage?.({ image: machine.image }, deps.buildLock, () => undefined);
  const id = await sandbox.create({ cpu: machine.cpu, memory_gib: machine.memory_gib, image: machine.image }, machine.id);
  setMachineRunning(db, user, machine.name, id);
  return id;
}

/** The sandbox a machine runs in: its recorded one when it is running, else a new one (newSandbox). */
export async function runningSandbox(db: Db, deps: SessionDeps, sandbox: SandboxAdapter, user: string, machine: MachineRow): Promise<string> {
  if (machine.state === "running" && machine.provider_sandbox_id !== null) return machine.provider_sandbox_id;
  return newSandbox(db, deps, sandbox, user, machine);
}

/**
 * Starts a session on the named machine, on any provider. A machine that is not running is started here (runningSandbox). A new session
 * gets its own conversation, login directory and working directory (a git worktree of `repo` when one is named). A resumed session
 * (`resume`, its id) gets its working directory and conversation back. The returned command runs in a tmux session on the sandbox; the
 * attach path that runs it is provider-specific (src/cli/claude-shell.ts).
 */
export async function startClaudeSession(db: Db, deps: SessionDeps, user: string, name: string, options: StartOptions = {}): Promise<SessionStart> {
  const machine = getMachine(db, user, name);
  const chosen = options.model ?? deps.models[0];
  if (chosen === undefined || !deps.models.includes(chosen)) throw new ConflictError(`${options.model ?? "no model"} is not a model this service runs`);
  if (options.resume !== undefined && options.repo !== undefined) throw new ConflictError("a repo is set when a session starts, not when it resumes");
  const login = loginFor(db, deps.secret, user);
  if (!login) throw new ConflictError("no Claude login: connect your subscription first");

  const sandbox = adapterOf(db, deps, user, machine);
  const sandboxId = await runningSandbox(db, deps, sandbox, user, machine);

  let session: string;
  let repo: string | null;
  if (options.resume !== undefined) {
    const old = getClaudeSession(db, user, machine.id, options.resume);
    session = old.id;
    repo = old.repo;
  } else {
    session = randomUUID();
    repo = options.repo ?? null;
    addClaudeSession(db, user, machine.id, session, repo);
  }
  const dir = sessionDir(session);
  // The plan comes first: its helper files go into the sandbox with the workspace and the login.
  const plan = await planLaunch(db, { tools: deps.tools, secret: deps.secret }, { user, machine: machine.id, session, model: chosen, config_dir: dir });
  // The files come before the setup, which seeds the GitHub token with the helpers it runs; the setup comes before the harness starts.
  // The seed goes into the config dir (CLAUDE_CONFIG_DIR), once: a start later keeps the files the session already has.
  const placement = [workspaceCommand(session, repo), seedCommand(dir), placeLogin(login, dir), placeFiles(plan.files)]
    .filter(Boolean)
    .join(" && ");
  let target = sandboxId;
  try {
    await sandbox.run(target, placement);
  } catch (err) {
    if (!(err instanceof SandboxGoneError)) throw err;
    // The provider removed the recorded sandbox (its timeout passed). The record is cleared first, so a failure below does not leave it pointing at a sandbox that is gone.
    clearMachineSandbox(db, user, name);
    // A resumed session's files and conversation were on that sandbox, so they are gone.
    if (options.resume !== undefined) throw new ConflictError(`the sandbox of ${name} was removed, so this session's conversation is gone: start a new session`);
    target = await newSandbox(db, deps, sandbox, user, machine);
    await sandbox.run(target, placement);
  }

  // The config dir and the work dir are written with the sandbox's own HOME, so they are set before HOME moves to the session's home.
  // After that, Claude Code reads its config through CLAUDE_CONFIG_DIR, which the shell set above.
  const launch = launchCommand(harnessAdapters["claude-code"], plan, { mode: "interactive", harnessSession: { id: session, resume: options.resume !== undefined }, configDir: CONFIG_DIR_WORD });
  // Claude runs in a tmux session on the sandbox, so it keeps running when the ssh connection drops. A reconnect runs this same
  // command: `new-session -A` attaches to the running session instead of starting another (src/cli/claude-shell.ts).
  const inner = `export CLAUDE_CONFIG_DIR=${dir} && cd ${sessionWorkdir(session)} && export HOME=${sessionHome(session)} && ${launch}`;
  // `; exit` ends the shell once tmux returns, so the connection closes when Claude finishes or the user detaches.
  return { command: `tmux new-session -A -s ${session} ${quote(inner)}; exit`, sandboxId: target, provider: machine.provider, notices: plan.notices, session, attach: sandbox.attach ?? null };
}

/**
 * Reads the login back when the session ends, so a token Claude Code refreshed in the sandbox is the one stored (src/claude/login.ts).
 * A read-back that fails keeps the stored login as it was; the session has already ended, so this returns false rather than throwing.
 */
export async function endClaudeSession(db: Db, deps: SessionDeps, user: string, name: string, session: string): Promise<boolean> {
  try {
    return await readBackLogin(db, deps, user, name, session);
  } finally {
    // The session's placeholders go, so its sandbox can no longer reach a connector (gateway/sessions.ts).
    await endSession(db, session);
  }
}

async function readBackLogin(db: Db, deps: SessionDeps, user: string, name: string, session: string): Promise<boolean> {
  const machine = getMachine(db, user, name);
  const login = loginFor(db, deps.secret, user);
  const provider = sandboxProviderOf(machine.provider);
  const sealed = connectionKey(db, user, provider, machine.connection ?? DEFAULT_CONNECTION);
  if (!login || !sealed || machine.provider_sandbox_id === null) return false;
  const sandbox = deps.sandbox(provider, open(deps.secret, sealed));
  const id = machine.provider_sandbox_id;
  return keepRefreshedLogin(db, deps.secret, login, user, sessionDir(session), (command) => sandbox.run(id, command)).catch(() => false);
}
