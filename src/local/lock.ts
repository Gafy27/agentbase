import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const execFileAsync = promisify(execFile);

// What a run records in its run dir. The ssh and agent pids are added by the tunnel once they start.
export const OwnerSchema = z.object({
  pid: z.number().int().positive(),
  ssh: z.number().int().positive().optional(),
  agent: z.number().int().positive().optional(),
});
export type Owner = z.infer<typeof OwnerSchema>;

const LockSchema = OwnerSchema.pick({ pid: true });

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The machine's lock is held by a live process. */
export class LockHeldError extends Error {}

/**
 * Takes the machine's lock, which guards the machine's setup and teardown only (a session's own work runs without it). Refuses with
 * LockHeldError if a live pid holds it; takes it over if that pid is dead.
 */
export async function takeLock(configDir: string, machine: string, pid = process.pid): Promise<() => Promise<void>> {
  const dir = join(configDir, 'locks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${machine}.lock`);
  for (;;) {
    try {
      await writeFile(file, `${JSON.stringify({ pid })}\n`, { flag: 'wx', mode: 0o600 });
      return () => rm(file, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const held = LockSchema.safeParse(await readJson(file));
    if (held.success && isAlive(held.data.pid)) {
      throw new LockHeldError(`machine ${machine} is in use by pid ${held.data.pid}`);
    }
    await rm(file, { force: true });
  }
}

/** Takes the machine's lock, waiting while another session holds it for setup or teardown. */
export async function takeLockWait(configDir: string, machine: string, waitMs = 120_000): Promise<() => Promise<void>> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return await takeLock(configDir, machine);
    } catch (err) {
      if (!(err instanceof LockHeldError) || Date.now() >= deadline) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * A live run on a machine: the pid of its run, the port its relay listens on in the sandbox, and the session it belongs to. These are
 * per machine (the port is a machine's), so they sit under the machine, not under the session.
 */
export const SessionSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().positive(),
  session: z.string().min(1),
});
export type Session = z.infer<typeof SessionSchema>;

const liveDir = (configDir: string, machine: string) => join(configDir, 'live', machine);

/** Records this run as live on the machine, for `session`. The returned function removes the record when the run ends. */
export async function addSession(configDir: string, machine: string, port: number, session: string, pid = process.pid): Promise<() => Promise<void>> {
  const dir = liveDir(configDir, machine);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${pid}.json`);
  await writeFile(file, `${JSON.stringify({ pid, port, session } satisfies Session)}\n`, { mode: 0o600 });
  return () => rm(file, { force: true });
}

/** The runs of a machine that are still alive. A record whose run is gone is removed. */
export async function liveSessions(configDir: string, machine: string): Promise<Session[]> {
  const dir = liveDir(configDir, machine);
  const names = await readdir(dir).catch(() => [] as string[]);
  const live: Session[] = [];
  for (const name of names) {
    const file = join(dir, name);
    const session = SessionSchema.safeParse(await readJson(file));
    if (session.success && isAlive(session.data.pid)) live.push(session.data);
    else await rm(file, { force: true });
  }
  return live;
}

/** Creates a fresh 0700 run dir and records this process as its owner. */
export async function makeRunDir(configDir: string): Promise<string> {
  const root = join(configDir, 'run');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, `${process.pid}-`));
  await chmod(dir, 0o700);
  await writeFile(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid } satisfies Owner), { mode: 0o600 });
  return dir;
}

async function killSsh(pid: number, comm = 'ssh'): Promise<void> {
  // A pid can be reused after a crash, so only signal it if it is still the program that was recorded.
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)]);
    if (stdout.trim() === comm) process.kill(pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
}

/** Removes run dirs whose owner is dead, and kills the ssh they recorded. */
export async function sweepStaleRuns(configDir: string): Promise<void> {
  const root = join(configDir, 'run');
  const entries = await readdir(root).catch(() => [] as string[]);
  for (const entry of entries) {
    const dir = join(root, entry);
    const owner = OwnerSchema.safeParse(await readJson(join(dir, 'owner.json')));
    if (owner.success && isAlive(owner.data.pid)) continue;
    if (owner.success && owner.data.ssh !== undefined) await killSsh(owner.data.ssh);
    if (owner.success && owner.data.agent !== undefined) await killSsh(owner.data.agent, 'ssh-agent');
    await rm(dir, { recursive: true, force: true });
  }
}
