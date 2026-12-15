import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs } from './cli.ts';

test('claude takes a machine and an optional model', () => {
  assert.deepEqual(parseArgs(['claude', '--machine', 'dev']), { cmd: 'claude', machine: 'dev', model: undefined, session: undefined });
  assert.deepEqual(parseArgs(['claude', '--machine', 'dev', '--model', 'claude-opus-5-5']), {
    cmd: 'claude',
    machine: 'dev',
    model: 'claude-opus-5-5',
    session: undefined,
  });
});

test('codex takes a machine, and is a command of its own', () => {
  assert.deepEqual(parseArgs(['codex', '--machine', 'dev']), { cmd: 'codex', machine: 'dev', model: undefined, session: undefined });
  assert.throws(() => parseArgs(['run', '--machine', 'dev']), 'run is no longer a command');
});

test('an agent command resumes a session with --session, and refuses a malformed one', () => {
  assert.deepEqual(parseArgs(['claude', '--machine', 'dev', '--session', 'a1b2c3d4-e5f6']), {
    cmd: 'claude',
    machine: 'dev',
    model: undefined,
    session: 'a1b2c3d4-e5f6',
  });
  assert.throws(() => parseArgs(['codex', '--machine', 'dev', '--session', '../x']));
});

test('an agent command without a machine is refused', () => {
  assert.throws(() => parseArgs(['claude']));
  assert.throws(() => parseArgs(['codex']));
});

test('pair accepts only the offered providers: InstaBox and E2B', () => {
  assert.deepEqual(parseArgs(['pair', 'instabox']), { cmd: 'pair', provider: 'instabox' });
  assert.deepEqual(parseArgs(['pair', 'e2b']), { cmd: 'pair', provider: 'e2b' });
  assert.throws(() => parseArgs(['pair', 'aws']));
  assert.throws(() => parseArgs(['pair', 'daytona']));
});

test('machines destroy needs a name', () => {
  assert.deepEqual(parseArgs(['machines', 'destroy', 'dev']), { cmd: 'machines', action: 'destroy', name: 'dev' });
  assert.throws(() => parseArgs(['machines', 'destroy']));
});

test('an unknown command is refused', () => {
  assert.throws(() => parseArgs(['daemon']));
});
