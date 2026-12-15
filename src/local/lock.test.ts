import assert from 'node:assert/strict';
import { mkdtemp, readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { addSession, liveSessions, makeRunDir, sweepStaleRuns, takeLock, takeLockWait } from './lock.ts';
import { freePort } from './run.ts';

const DEAD_PID = 2 ** 22 + 7; // above the default pid_max on Linux and macOS

async function configDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'agentbase-test-'));
}

test('a second run on a live lock is refused', async () => {
  const dir = await configDir();
  const release = await takeLock(dir, 'dev');
  await assert.rejects(takeLock(dir, 'dev'), /in use by pid/);
  await release();
  const again = await takeLock(dir, 'dev');
  await again();
});

test('a lock held by a dead pid is taken over', async () => {
  const dir = await configDir();
  await mkdir(join(dir, 'locks'), { recursive: true });
  await writeFile(join(dir, 'locks', 'dev.lock'), `${JSON.stringify({ pid: DEAD_PID })}\n`);
  const release = await takeLock(dir, 'dev');
  await release();
});

test('the sweep removes run dirs of dead owners and keeps live ones', async () => {
  const dir = await configDir();
  const live = await makeRunDir(dir);
  const dead = join(dir, 'run', `${DEAD_PID}-x`);
  await mkdir(dead, { recursive: true });
  await writeFile(join(dead, 'owner.json'), JSON.stringify({ pid: DEAD_PID }));

  await sweepStaleRuns(dir);

  assert.deepEqual(await readdir(join(dir, 'run')), [live.split('/').pop()]);
});

test('run dirs are 0700', async () => {
  const dir = await configDir();
  const run = await makeRunDir(dir);
  assert.equal((await stat(run)).mode & 0o777, 0o700);
});

test('runs on one machine are recorded with their session while they live, and a dead run is dropped', async () => {
  const dir = await configDir();
  const mine = await addSession(dir, 'dev', 8787, 'sess-a', process.pid);
  await addSession(dir, 'dev', 8788, 'sess-b', DEAD_PID);
  assert.deepEqual(await liveSessions(dir, 'dev'), [{ pid: process.pid, port: 8787, session: 'sess-a' }]);
  await mine();
  assert.deepEqual(await liveSessions(dir, 'dev'), []);
});

test('a new session takes the first port no live session holds', () => {
  assert.equal(freePort([], 8787), 8787);
  assert.equal(freePort([{ pid: 1, port: 8787, session: 'a' }, { pid: 2, port: 8788, session: 'b' }], 8787), 8789);
  assert.equal(freePort([{ pid: 1, port: 8788, session: 'a' }], 8787), 8787);
});

test('setup waits for the machine lock instead of refusing when another session is in setup', async () => {
  const dir = await configDir();
  const first = await takeLock(dir, 'dev');
  const second = takeLockWait(dir, 'dev', 5_000);
  setTimeout(() => void first(), 800);
  const release = await second;
  await release();
});
