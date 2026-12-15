import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { login, pair, putMachine, machineOf, setRelayVersion, type Ask } from '../agents/custody.ts';
import { claudeCode } from '../agents/claude-code/index.ts';
import { loadConfig, type Config } from './config.ts';
import { sshOpen } from '../sandbox/instabox/local.ts';
import type { Provider } from './provider.ts';
import { agentCommand, agentRun, machinesDestroy, machinesList, relayVersion } from './run.ts';
import { addSession } from './lock.ts';
import { SessionRecord } from './session.ts';
import type { SshAccess } from './tunnel.ts';

const access: SshAccess = {
  host: 'gw.example',
  port: 2222,
  username: 'machine-1',
  certificate: 'ssh-ed25519-cert-v01@openssh.com AAAA cert',
  knownHostsLine: '@cert-authority [gw.example]:2222 ssh-ed25519 AAAA ca',
};

/** Each test gets its own config directory, so the real ~/.config is never touched. */
async function isolate(): Promise<{ root: string; done: () => Promise<void> }> {
  const previous = process.env.XDG_CONFIG_HOME;
  const root = await mkdtemp(join(tmpdir(), 'agentbase-run-'));
  process.env.XDG_CONFIG_HOME = root;
  return {
    root,
    done: async () => {
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previous;
      await rm(root, { recursive: true, force: true });
    },
  };
}

const says: Ask = { confirm: async () => true, secret: async () => 'sk-ant-api03-test' };

/** A provider that records every call. The setup call answers with the relay version it holds; the readiness probe gets the proxy's 404. */
function fakeProvider(calls: string[], existing: { id: string; name: string }[] = []): Provider {
  return {
    async create(name) {
      calls.push(`create ${name}`);
      return 'sbx-1';
    },
    async resume(id) {
      calls.push(`resume ${id}`);
    },
    async pause(id) {
      calls.push(`pause ${id}`);
    },
    async destroy(id) {
      calls.push(`destroy ${id}`);
    },
    async list() {
      return existing;
    },
    // The same ssh session InstaBox uses, with the fake certificate.
    open: sshOpen(async () => access),
    async upload(_id, _local, remote) {
      calls.push(`upload ${remote}`);
    },
    // The sandbox's home, which the session's config is uploaded under.
    async exec() {
      return '/home/agent';
    },
  };
}

/** Fake ssh-agent, ssh-add and ssh. The relay (no -t) sleeps like a live channel; the terminal (-t) exits at once, so the session ends. */
async function fakeBins(dir: string, cfg: Config): Promise<Config> {
  const script = async (name: string, body: string) => {
    const bin = join(dir, name);
    await writeFile(bin, `#!/bin/sh\nOUT="${dir}"\n${body}\n`);
    await chmod(bin, 0o755);
    return bin;
  };
  const agent = await script('agent', `prev=""; for a in "$@"; do [ "$prev" = "-a" ] && : > "$a"; prev="$a"; done\nexec sleep 30`);
  const add = await script('add', 'cat "$1" > /dev/null');
  const ssh = await script(
    'ssh',
    `echo "$@" >> "$OUT/ssh-args"\nfor a in "$@"; do case "$a" in ControlPath=*) : > "\${a#ControlPath=}" ;; esac; done
case " $* " in *" -t "*) [ -f "$OUT/hang" ] && exec sleep 30; exit 0 ;; esac\nexec sleep 30`,
  );
  return { ...cfg, AGENTBASE_SSH: ssh, AGENTBASE_SSH_AGENT: agent, AGENTBASE_SSH_ADD: add, AGENTBASE_TUNNEL_POLL_MS: 20 };
}

async function withBins(root: string): Promise<Config> {
  const dir = join(root, 'bins');
  await mkdir(dir, { recursive: true });
  return fakeBins(dir, loadConfig({}));
}

test('a fresh run creates the sandbox, records it, pauses it, and leaves no lock or run dir behind', async () => {
  const { root, done } = await isolate();
  try {
    await login(says);
    await pair('instabox', says);
    const cfg = await withBins(root);
    const calls: string[] = [];
    await agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider: fakeProvider(calls) });

    assert.deepEqual(calls.filter((c) => !c.startsWith('upload')), ['create dev', 'pause sbx-1']);
    assert.equal(machineOf('dev')?.sandbox_id, 'sbx-1');
    assert.equal(existsSync(join(root, 'agentbase', 'locks', 'dev.lock')), false);
    assert.deepEqual(await readdir(join(root, 'agentbase', 'run')), []);
  } finally {
    await done();
  }
});

test('a sandbox that already holds the current relay is not uploaded again', async () => {
  const { root, done } = await isolate();
  try {
    await login(says);
    await pair('instabox', says);
    putMachine('dev', 'instabox', 'sbx-9');
    const cfg = await withBins(root);
    const calls: string[] = [];
    setRelayVersion('dev', await relayVersion());
    await agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider: fakeProvider(calls) });
    assert.equal(calls.some((c) => c.startsWith('upload /tmp/agentbase-relay')), false, 'the relay is not uploaded');
  } finally {
    await done();
  }
});

test('a known machine resumes, and its terminal continues the conversation through the relay port', async () => {
  const { root, done } = await isolate();
  try {
    await login(says);
    await pair('instabox', says);
    putMachine('dev', 'instabox', 'sbx-9');
    const cfg = await withBins(root);
    const calls: string[] = [];
    await agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider: fakeProvider(calls) });

    assert.equal(calls.includes('create dev'), false);
    assert.deepEqual(calls.filter((c) => !c.startsWith('upload')), ['resume sbx-9', 'pause sbx-9']);
    const args = await readFile(join(root, 'bins', 'ssh-args'), 'utf8');
    assert.match(args, /export HOME="\$HOME\/\.agentbase\/sessions\/[a-z0-9-]+\/home"; mkdir -p "\$HOME\/work" && cd "\$HOME\/work"; /);
    assert.match(args, /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:8787 ANTHROPIC_API_KEY=agentbase claude \$CONTINUE --model claude-sonnet-5-5/);
  } finally {
    await done();
  }
});

test('a run without a model credential refuses before it creates anything', async () => {
  const { root, done } = await isolate();
  try {
    await pair('instabox', says);
    const calls: string[] = [];
    await assert.rejects(
      agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg: await withBins(root), provider: fakeProvider(calls) }),
      /agentbase login/,
    );
    assert.deepEqual(calls, []);
    assert.equal(machineOf('dev'), undefined);
  } finally {
    await done();
  }
});

test('a SIGHUP from a closed terminal still pauses the sandbox and removes the run dir', async () => {
  const { root, done } = await isolate();
  try {
    await login(says);
    await pair('instabox', says);
    const cfg = await withBins(root);
    await writeFile(join(root, 'bins', 'hang'), '');
    const calls: string[] = [];
    const run = agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider: fakeProvider(calls) });

    // Wait until the terminal's ssh has started, then interrupt the run as the signal would.
    const started = join(root, 'bins', 'ssh-args');
    for (let i = 0; i < 200 && !(existsSync(started) && (await readFile(started, 'utf8')).includes('ANTHROPIC_BASE_URL')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    process.emit('SIGHUP');

    await assert.rejects(run, /interrupted/);
    assert.deepEqual(calls.filter((c) => !c.startsWith('upload')), ['create dev', 'pause sbx-1']);
    assert.deepEqual(await readdir(join(root, 'agentbase', 'run')), []);
    assert.equal(existsSync(join(root, 'agentbase', 'locks', 'dev.lock')), false);
  } finally {
    await done();
  }
});

const commandOptions = (sessionId: string) => ({
  agent: claudeCode,
  port: 8787,
  model: 'claude-opus-5-5',
  sessionHome: `$HOME/.agentbase/sessions/${sessionId}/home`,
  readySeconds: 30,
});

test('the agent runs only with a plain model id, and waits for the relay before it starts', () => {
  const command = agentCommand(commandOptions('aaaaaaaa-1111'));
  assert.match(command, /until \[ "\$\(node -e .*\)" = 404 \]; do/, 'the wait comes first');
  assert.match(command, /\[ \$i -ge 60 \]/, 'the wait is bounded by the ready time, two tries a second');
  assert.match(command, /ANTHROPIC_API_KEY=agentbase claude \$CONTINUE --model claude-opus-5-5$/);
  assert.throws(() => agentCommand({ ...commandOptions('aaaaaaaa-1111'), model: 'x; rm -rf ~' }));
});

test('every session works in $HOME/work of its own HOME, and the session id appears only in the HOME it sets', () => {
  const a = agentCommand(commandOptions('aaaaaaaa-1111'));
  const b = agentCommand(commandOptions('bbbbbbbb-2222'));
  for (const command of [a, b]) {
    assert.match(command, /^export HOME="\$HOME\/\.agentbase\/sessions\/[a-z0-9-]+\/home"; mkdir -p "\$HOME\/work" && cd "\$HOME\/work"; /);
  }
  assert.equal(a.replace(/export HOME="[^"]*"/, '').includes('aaaaaaaa-1111'), false);
  assert.throws(() => agentCommand({ ...commandOptions('aaaaaaaa-1111'), sessionHome: '$HOME/work; rm -rf ~' }));
});

test('the agent continues the conversation only when the session HOME already holds one', () => {
  const command = agentCommand(commandOptions('aaaaaaaa-1111'));
  assert.match(command, /if \[ -n "\$\(ls -A "\$HOME\/\.claude\/projects" 2>\/dev\/null\)" \]; then CONTINUE=--continue; else CONTINUE=; fi/);
});

test('the first-run answers go to the session HOME, and no CLAUDE_CONFIG_DIR is used', () => {
  const command = agentCommand(commandOptions('aaaaaaaa-1111'));
  assert.doesNotMatch(command, /CLAUDE_CONFIG_DIR/);
  const encoded = /echo ([A-Za-z0-9+/=]+) \| base64 -d/.exec(command)?.[1];
  assert.ok(encoded, 'the preset is in the command');
  const script = Buffer.from(encoded, 'base64').toString('utf8');
  assert.match(script, /fs\.writeFileSync\(h\+'\/\.claude\.json'/);
});

test('the state dir is a config value, validated, with $HOME as the default', () => {
  assert.equal(loadConfig({}).AGENTBASE_SANDBOX_STATEDIR, '$HOME/.agentbase');
  assert.equal(loadConfig({ AGENTBASE_SANDBOX_STATEDIR: '/var/agentbase' }).AGENTBASE_SANDBOX_STATEDIR, '/var/agentbase');
  assert.throws(() => loadConfig({ AGENTBASE_SANDBOX_STATEDIR: '$HOME/x; rm -rf ~' }));
});

test('two runs of one session share one HOME, and resume keeps its seed', async () => {
  const { root, done } = await isolate();
  try {
    await login(says);
    await pair('instabox', says);
    const cfg = await withBins(root);
    const calls: string[] = [];
    const provider = fakeProvider(calls);
    await agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider });
    const [sessionId] = await readdir(join(root, 'agentbase', 'sessions'));
    const local = join(root, 'agentbase', 'sessions', sessionId!, 'state', 'seed', '.claude', 'settings.json');
    await writeFile(local, '{"changed":true}\n');

    await agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider, session: sessionId });

    const ssh = await readFile(join(root, 'bins', 'ssh-args'), 'utf8');
    const homes = new Set([...ssh.matchAll(/export HOME="([^"]*)"/g)].map((m) => m[1]));
    assert.deepEqual([...homes], [`$HOME/.agentbase/sessions/${sessionId}/home`]);
    assert.equal(await readFile(local, 'utf8'), '{"changed":true}\n', 'resume does not overwrite the seed');
    assert.deepEqual(
      calls.filter((c) => c.startsWith('upload') && c.includes('/home/.claude') || c.includes('.claude')),
      [`upload /home/agent/.agentbase/sessions/${sessionId}/home/.claude`],
      'the seed is uploaded once, on the first run',
    );
    const record = SessionRecord.parse(JSON.parse(await readFile(join(root, 'agentbase', 'sessions', sessionId!, 'state', 'session.json'), 'utf8')));
    assert.equal(record.homeSeeded, true);
    assert.equal(record.branch, null);
  } finally {
    await done();
  }
});

test('two sessions get different HOMEs', async () => {
  const { root, done } = await isolate();
  try {
    await login(says);
    await pair('instabox', says);
    const cfg = await withBins(root);
    const provider = fakeProvider([]);
    await agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider });
    await agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider });
    assert.equal((await readdir(join(root, 'agentbase', 'sessions'))).length, 2);
    const ssh = await readFile(join(root, 'bins', 'ssh-args'), 'utf8');
    assert.equal(new Set([...ssh.matchAll(/export HOME="([^"]*)"/g)].map((m) => m[1])).size, 2);
  } finally {
    await done();
  }
});

test('a new session runs beside another live session without pausing the sandbox under it', async () => {
  const { root, done } = await isolate();
  try {
    await login(says);
    await pair('instabox', says);
    const cfg = await withBins(root);
    const calls: string[] = [];
    // Another run is live on the machine: a real child process, so its record is not the test's own.
    const other = spawn('sleep', ['30']);
    const unregister = await addSession(join(root, 'agentbase'), 'dev', 8790, 'other-session', other.pid!);
    try {
      await agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg, provider: fakeProvider(calls) });
      assert.deepEqual(calls.filter((c) => !c.startsWith('upload')), ['create dev'], 'the other session keeps the sandbox running');
    } finally {
      await unregister();
      other.kill();
    }
  } finally {
    await done();
  }
});

test('machines list shows the store machines, then the orphans the store does not know', async () => {
  const { done } = await isolate();
  try {
    await pair('instabox', says);
    putMachine('dev', 'instabox', 'sbx-1');
    const box = fakeProvider([], [
      { id: 'sbx-1', name: 'dev' },
      { id: 'sbx-7', name: 'lost' },
    ]);
    assert.deepEqual(await machinesList(box), ['dev\tinstabox\tsbx-1', 'orphan\tlost\tsbx-7']);
  } finally {
    await done();
  }
});

test('machines destroy removes a known machine by name, and an orphan by its id', async () => {
  const { done } = await isolate();
  try {
    await pair('instabox', says);
    putMachine('dev', 'instabox', 'sbx-1');
    const calls: string[] = [];
    const box = fakeProvider(calls, [{ id: 'sbx-7', name: 'lost' }]);
    await machinesDestroy('dev', box);
    await machinesDestroy('sbx-7', box);
    assert.deepEqual(calls, ['destroy sbx-1', 'destroy sbx-7']);
    assert.equal(machineOf('dev'), undefined);
    await assert.rejects(machinesDestroy('nope', box), /no machine named nope/);
  } finally {
    await done();
  }
});

test('a new machine with two providers paired refuses before it creates anything', async () => {
  const { root, done } = await isolate();
  try {
    await login(says);
    await pair('instabox', says);
    await pair('e2b', says);
    const calls: string[] = [];
    await assert.rejects(
      agentRun({ machine: 'dev', agent: claudeCode, model: 'claude-sonnet-5-5', cfg: await withBins(root), provider: fakeProvider(calls) }),
      /are paired and the machine is new/,
    );
    assert.deepEqual(calls, []);
    assert.equal(machineOf('dev'), undefined);
  } finally {
    await done();
  }
});
