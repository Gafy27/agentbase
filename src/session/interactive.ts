// An interactive Claude Code session on one of the user's machines (P18.2, D8). The server places the user's login in the machine's
// sandbox through the provider adapter, then returns the command the CLI runs there. The login is never in the response, so the CLI never holds it.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { keepRefreshedLogin, loginFor, placeLogin } from "../claude/login.ts";
import { sessionDir, sessionWorkdir } from "../claude/native.ts";
import { workspaceCommand } from "./workspace.ts";
import { harnessAdapters } from "../harness/index.ts";
import { open } from "../credentials/vault.ts";
import { DEFAULT_CONNECTION, type KeyedProvider } from "../sandbox/record.ts";
import type { BuildLock } from "../sandbox/provision.ts";
import type { MachineRow } from "../storage/entities.ts";
import { addClaudeSession, connectionKey, ConflictError, getClaudeSession, getMachine, setMachineRunning, type Db } from "../storage/store.ts";
import { SandboxGoneError, type Adapters, type SandboxAdapter } from "../ports.ts";
import { launchCommand, planLaunch, type LaunchConfig } from "./launch.ts";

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

export const SessionStart = z.object({ command: z.string(), sandboxId: z.string(), notices: z.array(z.string()), session: z.string() });
export type SessionStart = z.infer<typeof SessionStart>;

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
async function runningSandbox(db: Db, deps: SessionDeps, sandbox: SandboxAdapter, user: string, machine: MachineRow): Promise<string> {
  if (machine.state === "running" && machine.provider_sandbox_id !== null) return machine.provider_sandbox_id;
  return newSandbox(db, deps, sandbox, user, machine);
}

/**
 * Starts a session on the named machine. The machine must be an InstaBox machine (the interactive shell is InstaBox only). A machine that is
 * not running is started here (runningSandbox). A new session gets its own conversation, login directory and working directory (a git
 * worktree of `repo` when one is named). A resumed session (`resume`, its id) gets its working directory and conversation back.
 */
export async function startClaudeSession(db: Db, deps: SessionDeps, user: string, name: string, options: StartOptions = {}): Promise<SessionStart> {
  const machine = getMachine(db, user, name);
  if (machine.provider !== "instabox") throw new ConflictError("the interactive shell is InstaBox only");
  const chosen = options.model ?? deps.models[0];
  if (chosen === undefined || !deps.models.includes(chosen)) throw new ConflictError(`${options.model ?? "no model"} is not a model this service runs`);
  if (options.resume !== undefined && options.repo !== undefined) throw new ConflictError("a repo is set when a session starts, not when it resumes");
  const login = loginFor(db, deps.secret, user);
  if (!login) throw new ConflictError("no Claude login: connect your subscription first");

  const provider = machine.provider as KeyedProvider;
  const sealed = connectionKey(db, user, provider, machine.connection ?? DEFAULT_CONNECTION);
  if (!sealed) throw new ConflictError(`no ${provider} connection for sandbox ${name}`);
  const sandbox = deps.sandbox(provider, open(deps.secret, sealed));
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
  const placement = `${workspaceCommand(session, repo)} && ${placeLogin(login, dir)}`;
  let target = sandboxId;
  try {
    await sandbox.run(target, placement);
  } catch (err) {
    if (!(err instanceof SandboxGoneError)) throw err;
    // The provider removed the recorded sandbox (its timeout passed). A resumed session's files and conversation were on it, so they are gone.
    if (options.resume !== undefined) throw new ConflictError(`the sandbox of ${name} was removed, so this session's conversation is gone: start a new session`);
    target = await newSandbox(db, deps, sandbox, user, machine);
    await sandbox.run(target, placement);
  }

  const plan = await planLaunch(db, { tools: deps.tools }, { user, machine: machine.id, model: chosen, config_dir: dir });
  const launch = launchCommand(harnessAdapters["claude-code"], plan, { mode: "interactive", harnessSession: { id: session, resume: options.resume !== undefined }, configDir: dir });
  return { command: `cd ${sessionWorkdir(session)} && ${launch}`, sandboxId: target, notices: plan.notices, session };
}

/**
 * Reads the login back when the session ends, so a token Claude Code refreshed in the sandbox is the one stored (src/claude/login.ts).
 * A read-back that fails keeps the stored login as it was; the session has already ended, so this returns false rather than throwing.
 */
export async function endClaudeSession(db: Db, deps: SessionDeps, user: string, name: string, session: string): Promise<boolean> {
  const machine = getMachine(db, user, name);
  const login = loginFor(db, deps.secret, user);
  const provider = machine.provider as KeyedProvider;
  const sealed = connectionKey(db, user, provider, machine.connection ?? DEFAULT_CONNECTION);
  if (!login || !sealed || machine.provider_sandbox_id === null) return false;
  const sandbox = deps.sandbox(provider, open(deps.secret, sealed));
  const id = machine.provider_sandbox_id;
  return keepRefreshedLogin(db, deps.secret, login, user, sessionDir(session), (command) => sandbox.run(id, command)).catch(() => false);
}
