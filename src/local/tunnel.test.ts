import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { loadConfig } from './config.ts';
import { relayCommand } from './relay/local.ts';
import { ephemeralKey, openTunnel, sshArgs, type SshAccess, type TunnelSettings } from './tunnel.ts';

const base = loadConfig({});
const access: SshAccess = {
  host: 'gw.example',
  port: 2222,
  username: 'machine-1',
  certificate: 'ssh-ed25519-cert-v01@openssh.com AAAA cert',
  knownHostsLine: '@cert-authority [gw.example]:2222 ssh-ed25519 AAAA ca',
};

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agentbase-tunnel-'));
  await writeFile(join(dir, 'owner.json'), JSON.stringify({ pid: process.pid }));
  return dir;
}

/** A fake program: runs `body` in `dir` with `$OUT` set to the directory the test reads from. */
async function fake(dir: string, name: string, body: string): Promise<string> {
  const bin = join(dir, name);
  await writeFile(bin, `#!/bin/sh\nOUT="${dir}"\n${body}\n`);
  await chmod(bin, 0o755);
  return bin;
}

/** The fakes for a healthy run: the agent creates its socket, ssh-add copies the key it is given, ssh copies what it was handed. */
async function healthyFakes(dir: string): Promise<TunnelSettings> {
  const agent = await fake(dir, 'agent', `prev=""; for a in "$@"; do [ "$prev" = "-a" ] && : > "$a"; prev="$a"; done\nexec sleep 30`);
  const add = await fake(dir, 'add', `cat "$1" > "$OUT/added"`);
  const ssh = await fake(
    dir,
    'ssh',
    `prev=""
for a in "$@"; do
  [ "$prev" = "-i" ] && cat "$a" > "$OUT/pub"
  case "$a" in
    CertificateFile=*) cat "\${a#CertificateFile=}" > "$OUT/cert" ;;
    UserKnownHostsFile=*) cat "\${a#UserKnownHostsFile=}" > "$OUT/known" ;;
    ControlPath=*) : > "\${a#ControlPath=}" ;;
  esac
  prev="$a"
done
exec sleep 30`,
  );
  return { ...base, AGENTBASE_SSH: ssh, AGENTBASE_SSH_AGENT: agent, AGENTBASE_SSH_ADD: add, AGENTBASE_TUNNEL_POLL_MS: 20 };
}

test('the ephemeral key is an Ed25519 key that ssh-keygen reads back as the same public key', async () => {
  const dir = await scratch();
  const key = ephemeralKey('agentbase-test');
  await writeFile(join(dir, 'k'), key.privatePem, { mode: 0o600 });
  const derived = execFileSync('ssh-keygen', ['-y', '-f', join(dir, 'k')], { encoding: 'utf8' }).trim();
  assert.equal(derived, key.publicKey);
  assert.match(key.privatePem, /^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
});

test('each key is new', () => {
  assert.notEqual(ephemeralKey('a').publicKey, ephemeralKey('a').publicKey);
});

test('ssh runs the relay as its exec channel, with no reverse forward and the same auth flags', () => {
  const command = relayCommand({ ...base, AGENTBASE_TUNNEL_PORT: 9000, AGENTBASE_TUNNEL_FRAME_BYTES: 4096, AGENTBASE_TUNNEL_RELAY_DIR: '/r' });
  const args = sshArgs({
    access,
    paths: { key: '/run/k', pub: '/run/p', cert: '/run/c', known: '/run/h', agent: '/run/a.sock', control: '/run/cm' },
    settings: { ...base, AGENTBASE_SSH_ALIVE_SECONDS: 7, AGENTBASE_SSH_ALIVE_COUNT: 3 },
    command,
  });
  const joined = args.join(' ');
  assert.equal(command, 'node /r/sandbox.ts 9000 4096');
  assert.ok(joined.includes('ControlMaster=auto -o ControlPath=/run/cm'), 'the terminal shares this connection');
  assert.ok(!args.includes('-R') && !args.includes('-N'), 'no reverse forward, no port-forward-only mode');
  assert.ok(joined.includes('ServerAliveInterval=7') && joined.includes('ServerAliveCountMax=3'));
  assert.ok(joined.includes('IdentityAgent=/run/a.sock') && joined.includes('StrictHostKeyChecking=yes'));
  assert.ok(joined.includes('UserKnownHostsFile=/run/h') && joined.includes('GlobalKnownHostsFile=/dev/null'));
  assert.equal(args.at(-2), 'machine-1@gw.example');
  assert.equal(args.at(-1), command);
});

test('a malformed frame on the channel ends ssh, so the run fails closed', async () => {
  const dir = await scratch();
  const cfg = await healthyFakes(dir);
  const ssh = await fake(dir, 'ssh-garbage', 'printf "garbage-garbage-garbage"; exec sleep 30');
  const tunnel = await openTunnel({ dir, access, key: ephemeralKey('t'), socketPath: join(dir, 'm.sock'), settings: { ...cfg, AGENTBASE_SSH: ssh } });
  assert.equal(await tunnel.exited, null, 'ssh was killed, not left running');
});

test('the key goes into the agent only, and nothing is left on disk once ssh exits', async () => {
  const dir = await scratch();
  const key = ephemeralKey('agentbase-test');
  const tunnel = await openTunnel({ dir, access, key, socketPath: join(dir, 'model.sock'), settings: await healthyFakes(dir) });
  await tunnel.ready();
  while (!existsSync(join(dir, 'known'))) await sleep(10); // the fake ssh writes its inputs last; wait before ssh is killed
  tunnel.close();
  await tunnel.exited;

  assert.equal(await readFile(join(dir, 'added'), 'utf8'), key.privatePem, 'the key was added to the agent');
  assert.equal(await readFile(join(dir, 'pub'), 'utf8'), `${key.publicKey}\n`);
  assert.equal(await readFile(join(dir, 'cert'), 'utf8'), `${access.certificate}\n`);
  assert.equal(await readFile(join(dir, 'known'), 'utf8'), `${access.knownHostsLine}\n`);
  for (const name of ['ssh-key', 'ssh-pub', 'ssh-cert', 'ssh-known', 'agent.sock']) assert.equal(existsSync(join(dir, name)), false, name);
  const owner = JSON.parse(await readFile(join(dir, 'owner.json'), 'utf8'));
  assert.equal(typeof owner.ssh, 'number', 'the ssh pid is recorded for the sweep');
  assert.equal(typeof owner.agent, 'number', 'the agent pid is recorded for the sweep');
});

test('when ssh exits before the forward is up, the run fails at once and nothing is left', async () => {
  const dir = await scratch();
  const cfg = await healthyFakes(dir);
  const ssh = await fake(dir, 'ssh-exit', 'exit 7');
  const tunnel = await openTunnel({ dir, access, key: ephemeralKey('t'), socketPath: join(dir, 'm.sock'), settings: { ...cfg, AGENTBASE_SSH: ssh } });
  assert.equal(await tunnel.exited, 7);
  await assert.rejects(tunnel.ready(), /ssh exited, so the tunnel is down/);
  assert.equal(existsSync(join(dir, 'agent.sock')), false);
});

test('a key the agent cannot load fails the run before ssh starts', async () => {
  const dir = await scratch();
  const cfg = await healthyFakes(dir);
  const add = await fake(dir, 'add-fail', 'cat "$1" > /dev/null; exit 1');
  const tunnel = await openTunnel({ dir, access, key: ephemeralKey('t'), socketPath: join(dir, 'm.sock'), settings: { ...cfg, AGENTBASE_SSH_ADD: add } });
  await assert.rejects(tunnel.ready());
  assert.equal(await tunnel.exited, null);
  assert.equal(existsSync(join(dir, 'pub')), false, 'ssh never got its identity');
});

test('a missing ssh binary is reported as an exit with no code', async () => {
  const dir = await scratch();
  const cfg = { ...(await healthyFakes(dir)), AGENTBASE_SSH: join(dir, 'no-such-ssh') };
  const tunnel = await openTunnel({ dir, access, key: ephemeralKey('t'), socketPath: join(dir, 'm.sock'), settings: cfg });
  assert.equal(await tunnel.exited, null);
});
