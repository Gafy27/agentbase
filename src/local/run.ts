// One run of `agentbase claude` or `agentbase codex` (P19.5). A run belongs to a session (P19.6): it takes the machine's lock, serves the proxy on a socket in
// its run dir, creates or resumes the sandbox, opens the tunnel and runs the agent in the sandbox's terminal. However it ends, it
// closes the tunnel and the socket, pauses the sandbox, releases the lock and removes its run dir. A SIGKILL skips all of that (D6).

import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  machineOf,
  machines,
  modelCredential,
  pairedProviders,
  providerKey,
  type PairableProvider,
  putMachine,
  removeMachine,
  setRelayVersion,
  storePath,
} from '../agents/custody.ts';
import type { AgentProvider } from '../agents/agent.ts';
import { startProxy } from '../agents/proxy.ts';
import { SandboxPath, type Config } from './config.ts';
import { PairableName } from '../sandbox/index.ts';
import { addSession, liveSessions, makeRunDir, type Session, sweepStaleRuns, takeLockWait } from './lock.ts';
import { createSession, loadSession, localAgentDir, newSessionId, saveSession, SessionId, stateDir, type SessionRecord } from './session.ts';
import { MachineName, type Provider, type Session as ProviderSession, type Terminal, type TerminalIO } from './provider.ts';
import { sandboxNamed } from '../sandbox/index.ts';
import { stageRelay } from './relay/local.ts';

/** Every run's state lives beside the store (P19.4 C2), so both are found from one place. */
export const configDir = (): string => dirname(storePath());

/**
 * The provider a machine is run on (P19.3). Its key is read from the store only (P19.5 step 1); a provider that is not paired refuses.
 * Daytona and Freestyle are paired but not implemented, so they refuse too.
 */
export function providerFor(cfg: Config, kind: PairableProvider): Provider {
  const key = providerKey(kind);
  if (!key) throw new Error(`no provider key: run \`agentbase pair ${kind}\` first`);
  const local = sandboxNamed(kind).local;
  if (!local) throw new Error(`provider ${kind} is not offered yet`);
  return local(key, cfg);
}

/**
 * The provider a machine runs on. A machine in the store keeps the provider its sandbox was created with. A new machine takes the one
 * paired provider; with none or several paired it refuses, so nothing defaults to a provider the operator did not choose.
 */
export function chooseProvider(input: { known?: PairableProvider; paired: PairableProvider[] }): PairableProvider {
  if (input.known) return input.known;
  if (input.paired.length === 1) return input.paired[0];
  if (input.paired.length === 0) throw new Error(`no provider is paired: run \`agentbase pair <${PairableName.options.join('|')}>\` first`);
  throw new Error(`${input.paired.join(' and ')} are paired and the machine is new: pair only the provider you want, or remove the other with a fresh store`);
}

/** The placeholder key the sandbox's agent is given. It is not a secret: the real credential stays on this computer (P19.2 X2). */
export const SANDBOX_KEY = 'agentbase';

/**
 * The session's HOME in the sandbox, as the sandbox's shell sees it (`$HOME` is expanded there). The session id is in this path and
 * nowhere the agent types: the agent works in `$HOME/work` and its config is `$HOME/.<agent dir>`, both the same for every session.
 */
export const sandboxHome = (cfg: Pick<Config, 'AGENTBASE_SANDBOX_STATEDIR'>, sessionId: string): string =>
  `${cfg.AGENTBASE_SANDBOX_STATEDIR}/sessions/${SessionId.parse(sessionId)}/home`;

/**
 * What the sandbox's terminal runs (P19.5 step 6), as one command so no provider call is spent on it. In order: it sets HOME to the
 * session's own HOME and enters `$HOME/work`; the terminal waits until the relay answers 404, which is the proxy refusing `/` (P19.3 D3);
 * then the agent starts, with its own first-run answers and its own way of continuing a conversation (its `local`, src/agents/agent.ts).
 */
export function agentCommand(input: { agent: AgentProvider; port: number; model: string; sessionHome: string; readySeconds: number }): string {
  const sessionHome = SandboxPath.parse(input.sessionHome);
  // The right side of the export expands before HOME changes, so the session home is built from the sandbox's own home.
  const enter = `export HOME="${sessionHome}"; mkdir -p "$HOME/work" && cd "$HOME/work"; `;
  const origin = `http://127.0.0.1:${input.port}`;
  const probe = `node -e "fetch('${origin}/').then(r=>process.stdout.write(String(r.status)),()=>process.stdout.write('down'))"`;
  const tries = input.readySeconds * 2; // one try every half second
  const wait = `i=0; until [ "$(${probe})" = 404 ]; do i=$((i+1)); [ $i -ge ${tries} ] && { echo "the relay did not answer" >&2; exit 1; }; sleep 0.5; done`;
  return `${enter}${wait}; ${input.agent.local({ origin, key: SANDBOX_KEY, model: input.model })}`;
}

const tunnelDown = (agent: AgentProvider, name: string, session: string) =>
  `tunnel down, session ended, run \`agentbase ${agent.binary} --machine ${name} --session ${session}\` to resume\n`;

/** A hash of the relay's two source files. A machine whose record holds this version needs no upload. */
export async function relayVersion(): Promise<string> {
  const hash = createHash('sha256');
  for (const name of ['frame.ts', 'sandbox.ts']) hash.update(await readFile(new URL(`relay/${name}`, import.meta.url)));
  return hash.digest('hex');
}

async function uploadRelay(box: Provider, id: string, dir: string, cfg: Config): Promise<void> {
  const local = join(dir, 'relay');
  await mkdir(local);
  await stageRelay(local);
  await box.upload(id, local, cfg.AGENTBASE_TUNNEL_RELAY_DIR);
}

export interface RunInput {
  machine: string;
  /** The agent the run starts. A resumed session must be run with the agent it was started with. */
  agent: AgentProvider;
  model: string;
  cfg: Config;
  /** The session to resume. Left out, the run starts a new session. */
  session?: string;
  /** Injected by tests; the real run uses the machine's paired provider account. */
  provider?: Provider;
}

/** The run's terminal size: this computer's terminal, or 80 by 24 when there is none. */
const termSize = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });

/** SIGINT, SIGTERM or SIGHUP (the terminal closed) at any point rejects the returned promise, so every await in the run reaches its cleanup (P19.5 step 7). */
function interrupts(): { promise: Promise<never>; release: () => void } {
  let fire!: (err: Error) => void;
  const promise = new Promise<never>((_, reject) => (fire = reject));
  promise.catch(() => undefined);
  const onSignal = () => fire(new Error('interrupted: the sandbox is being paused'));
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  return {
    promise,
    release: () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('SIGHUP', onSignal);
    },
  };
}

/**
 * The relay port for a new run: the first at or after `base` that no live run of the machine holds. Each run's relay listens on its own
 * port in the sandbox, so runs on one machine do not collide.
 */
export function freePort(live: Session[], base: number): number {
  const taken = new Set(live.map((s) => s.port));
  let port = base;
  while (taken.has(port)) port += 1;
  return port;
}

/** A sandbox path with `$HOME` replaced by the sandbox's own home: an upload takes a literal path. */
const atHome = (path: string, home: string): string => path.replace(/^\$HOME(?=\/|$)/, home);

/**
 * Runs one session on a machine. Runs of the same session share its HOME and so its conversation; runs of different sessions have
 * separate HOMEs and can run side by side.
 */
export async function agentRun({ machine, agent, model, cfg, provider, session: requested }: RunInput): Promise<void> {
  const name = MachineName.parse(machine);
  const credential = modelCredential(agent.login.provider);
  if (!credential) throw new Error(`no ${agent.name} login: run \`agentbase login\` first`);
  const known = machineOf(name);
  const kind = chooseProvider({ known: known?.provider, paired: pairedProviders() });
  const box = provider ?? providerFor(cfg, kind);

  const root = configDir();
  await sweepStaleRuns(root);
  // The machine's lock covers only setup and teardown, so runs side by side.
  let unlockSetup: (() => Promise<void>) | undefined = await takeLockWait(root, name);
  const started = Date.now();
  const dir = await makeRunDir(root);
  const socketPath = join(dir, 'model.sock');
  const signals = interrupts();
  let server: Server | undefined;
  let id: string | undefined;
  let unregister: (() => Promise<void>) | undefined;
  let session: ProviderSession | undefined;
  let term: Terminal | undefined;
  let onResize: (() => void) | undefined;
  try {
    // Each session has its own HOME in the sandbox, so runs of different sessions do not share a work root or a config.
    const sessionId = requested === undefined ? newSessionId() : SessionId.parse(requested);
    const record: SessionRecord =
      requested === undefined ? await createSession(root, name, sessionId, agent) : await loadSession(root, sessionId, name);
    if (record.agent !== agent.name) throw new Error(`session ${sessionId} runs ${record.agent}, not ${agent.name}: run it with --agent ${record.agent}`);
    const home = sandboxHome(cfg, sessionId);

    // Elapsed time per startup step, in the session's run log rather than the terminal (P19.5 step 1-6).
    const logFile = join(stateDir(root, sessionId), 'run.log');
    const mark = (step: string) => appendFileSync(logFile, `${new Date().toISOString()} +${Date.now() - started}ms ${step}\n`, { mode: 0o600 });
    mark('lock taken');

    // The proxy's request log goes to a file: the same terminal is drawing the agent, so a line on stdout would show in the chat.
    server = await startProxy(
      { socketPath, credential, requestsPerMinute: cfg.AGENTBASE_PROXY_RPM, allowedPaths: cfg.AGENTBASE_PROXY_PATHS ?? agent.proxy.paths },
      agent.proxy,
      { log: (line) => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }) },
    );

    // A known machine resumes its disk (D1). A new one is recorded as soon as it exists (D3).
    if (known) {
      id = known.sandbox_id;
    } else {
      id = await box.create(name);
      putMachine(name, kind, id);
    }
    const sandbox = id;
    mark('sandbox ready');

    // The relay is uploaded only when this machine's record says it holds another version. The session's config is uploaded once,
    // on its first run, and never again: a resumed session keeps its own config. Both uploads need a running sandbox.
    const version = await relayVersion();
    const upload = known?.relay_version !== version;
    const seed = !record.homeSeeded;
    if (known && (upload || seed)) await box.resume(sandbox);
    if (upload) {
      await uploadRelay(box, sandbox, dir, cfg);
      setRelayVersion(name, version);
    }
    mark(upload ? 'relay uploaded' : 'relay current');
    if (seed) {
      const realHome = (await box.exec(sandbox, 'printf %s "$HOME"')).trim();
      if (!realHome.startsWith('/')) throw new Error(`the sandbox reported no home directory: ${JSON.stringify(realHome)}`);
      await box.upload(sandbox, localAgentDir(root, sessionId, agent.dir), `${atHome(home, realHome)}/.${agent.dir}`);
      await saveSession(root, { ...record, homeSeeded: true });
      mark('session home seeded');
    }

    // The port is chosen and recorded under the setup lock, so two runs starting together never take the same one. Recording the run
    // ends the setup: the machine is free for the next run.
    const port = freePort(await liveSessions(root, name), cfg.AGENTBASE_TUNNEL_PORT);
    unregister = await addSession(root, name, port, sessionId);
    await unlockSetup();
    unlockSetup = undefined;

    // The provider opens the channel that carries the model traffic to the run's socket (S3, S4).
    session = await box.open(sandbox, {
      name,
      dir,
      socketPath,
      settings: { ...cfg, AGENTBASE_TUNNEL_PORT: port },
      log: (line) => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }),
    });
    const link = session;
    await Promise.race([link.ready(), signals.promise]);
    mark('tunnel open');

    process.stdout.write(`session ${sessionId} on ${name}\n`);
    const io: TerminalIO = { input: process.stdin, output: process.stdout, size: termSize() };
    term = await link.terminal(
      agentCommand({
        agent,
        port,
        model,
        sessionHome: home,
        readySeconds: cfg.AGENTBASE_TUNNEL_READY_SECONDS,
      }),
      io,
    );
    const current = term;
    // The terminal follows this computer's window size.
    onResize = () => void current.resize(termSize());
    process.stdout.on('resize', onResize);
    mark('terminal started');
    const ended = await Promise.race([
      current.exited.then(() => 'agent' as const),
      link.exited.then(() => 'tunnel' as const),
      signals.promise,
    ]);
    if (ended === 'tunnel') process.stdout.write(tunnelDown(agent, name, sessionId));
  } finally {
    try {
      if (onResize) process.stdout.off('resize', onResize);
      await term?.kill().catch(() => undefined);
      session?.close();
      await session?.exited;
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
    } finally {
      signals.release();
      await rm(dir, { recursive: true, force: true });
      // Teardown, under the lock: this run leaves, and the sandbox pauses only when no other run is still running on it.
      await unlockSetup?.();
      const unlock = await takeLockWait(root, name);
      try {
        await unregister?.();
        if (id && (await liveSessions(root, name)).length === 0) await box.pause(id);
      } finally {
        await unlock();
      }
    }
  }
}

/** P19.5 `machines list`: the store's machines, then every `agentbase-*` sandbox the store does not know (orphans, D5). */
export async function machinesList(box: Provider): Promise<string[]> {
  const known = machines();
  const rows = known.map((m) => `${m.name}\t${m.provider}\t${m.sandbox_id}`);
  const orphans = (await box.list()).filter((s) => !known.some((m) => m.sandbox_id === s.id));
  return [...rows, ...orphans.map((s) => `orphan\t${s.name}\t${s.id}`)];
}

/** P19.5 `machines destroy`: a machine by name, or an orphan by its sandbox id (D2, T7). Nothing else deletes a sandbox. */
export async function machinesDestroy(target: string, box: Provider): Promise<void> {
  const known = machineOf(target);
  if (!known) {
    const orphan = (await box.list()).find((s) => s.id === target);
    if (!orphan) throw new Error(`no machine named ${target}, and no sandbox with that id`);
    await box.destroy(orphan.id);
    return;
  }
  // A machine with sessions running is in use, so it is not destroyed under them.
  const release = await takeLockWait(configDir(), target);
  try {
    if ((await liveSessions(configDir(), target)).length > 0) throw new Error(`machine ${target} has sessions running: exit them first`);
    await box.destroy(known.sandbox_id);
    removeMachine(target);
  } finally {
    await release();
  }
}
