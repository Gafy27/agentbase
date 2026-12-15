// The run's SSH channel (P19.3). One ssh process runs the sandbox relay as an exec channel, and this side bridges the channel's
// frames to the run's model socket (S3). InstaBox refuses -R, so the model path is not a reverse forward.
// The ephemeral private key never touches a file: it goes through a named pipe into a per-run ssh-agent, which holds it in
// memory, and ssh signs through that agent (D4). The public material (the key's public line, the certificate, the host CA) is
// not secret and is written as 0600 files in the run dir, removed when ssh exits; ssh reads known_hosts more than once, which a
// pipe cannot serve. ssh's death is the run's end, and closing it is revocation (S2).

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Config } from './config.ts';
import { OwnerSchema } from './lock.ts';
import { bridge, relayCommand } from './relay/local.ts';

const run = promisify(execFile);

/** What a provider gives one run to reach the sandbox's sshd: where, as whom, with which certificate, and the host CA to trust. */
export const SshAccess = z.object({
  host: z.string().min(1),
  port: z.number().int().positive(),
  username: z.string().min(1),
  certificate: z.string().min(1),
  /** A known_hosts line for the provider's host CA only (`@cert-authority ...`). */
  knownHostsLine: z.string().min(1),
});
export type SshAccess = z.infer<typeof SshAccess>;

export type TunnelSettings = Pick<
  Config,
  | 'AGENTBASE_SSH'
  | 'AGENTBASE_SSH_AGENT'
  | 'AGENTBASE_SSH_ADD'
  | 'AGENTBASE_SSH_ALIVE_SECONDS'
  | 'AGENTBASE_SSH_ALIVE_COUNT'
  | 'AGENTBASE_TUNNEL_READY_SECONDS'
  | 'AGENTBASE_TUNNEL_POLL_MS'
  | 'AGENTBASE_TUNNEL_PORT'
  | 'AGENTBASE_TUNNEL_RELAY_DIR'
  | 'AGENTBASE_TUNNEL_FRAME_BYTES'
>;

const str = (bytes: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length);
  return Buffer.concat([len, bytes]);
};

export interface EphemeralKey {
  /** authorized_keys form, for the provider's sshCert. */
  publicKey: string;
  /** OpenSSH private key, PEM. Only ever in memory, or in a pipe on its way into the agent. */
  privatePem: string;
}

/** An Ed25519 key made in memory, encoded in OpenSSH's own format (`openssh-key-v1`, no passphrase). */
export function ephemeralKey(comment: string): EphemeralKey {
  const pair = generateKeyPairSync('ed25519');
  const pub = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x!, 'base64url');
  const seed = Buffer.from(pair.privateKey.export({ format: 'jwk' }).d!, 'base64url');
  const type = Buffer.from('ssh-ed25519');
  const pubBlob = Buffer.concat([str(type), str(pub)]);
  const check = randomBytes(4);
  const priv = Buffer.concat([check, check, str(type), str(pub), str(Buffer.concat([seed, pub])), str(Buffer.from(comment))]);
  const padding = Buffer.from(Array.from({ length: (8 - (priv.length % 8)) % 8 }, (_, i) => i + 1));
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    str(Buffer.from('none')),
    str(Buffer.from('none')),
    str(Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 1]),
    str(pubBlob),
    str(Buffer.concat([priv, padding])),
  ]);
  const lines = body.toString('base64').match(/.{1,70}/g) ?? [];
  return {
    publicKey: `ssh-ed25519 ${pubBlob.toString('base64')} ${comment}`,
    privatePem: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`,
  };
}

export interface TunnelPaths {
  /** The key, read once by ssh-add. */
  key: string;
  /** The public key line, which ssh matches against the agent's key. Public, so a 0600 file. */
  pub: string;
  /** The certificate and the host CA's known_hosts line. Public, so 0600 files. */
  cert: string;
  known: string;
  /** The agent's socket, 0600 in the run dir. */
  agent: string;
  /** The shared connection's socket: the relay's ssh is the master, and the terminal's ssh reuses its connection (no second handshake). */
  control: string;
}

/** The ssh argv: agent-held key with the certificate, the provider's host CA only, and the remote command (the relay) as the channel. */
export function sshArgs(input: { access: SshAccess; paths: TunnelPaths; settings: TunnelSettings; command: string; tty?: boolean }): string[] {
  const { access, paths, settings: s } = input;
  return [
    input.tty ? '-t' : '-T', '-F', 'none',
    '-p', String(access.port),
    '-i', paths.pub,
    '-o', 'IdentitiesOnly=yes',
    '-o', `IdentityAgent=${paths.agent}`,
    // The relay's ssh is the one master; the terminal's ssh only ever joins it (two masters on one path disable multiplexing).
    '-o', input.tty ? 'ControlMaster=no' : 'ControlMaster=auto',
    '-o', `ControlPath=${paths.control}`,
    '-o', `CertificateFile=${paths.cert}`,
    '-o', `UserKnownHostsFile=${paths.known}`,
    '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'BatchMode=yes',
    '-o', 'TCPKeepAlive=yes',
    '-o', `ServerAliveInterval=${s.AGENTBASE_SSH_ALIVE_SECONDS}`,
    '-o', `ServerAliveCountMax=${s.AGENTBASE_SSH_ALIVE_COUNT}`,
    '-o', `ConnectTimeout=${s.AGENTBASE_TUNNEL_READY_SECONDS}`,
    `${access.username}@${access.host}`,
    input.command,
  ];
}

export interface Tunnel {
  /** Resolves with ssh's exit code (null when it did not start or was killed by a signal), after the run's pipes and agent are gone. */
  exited: Promise<number | null>;
  /** Resolves once the shared connection is authenticated. Rejects if the key cannot be loaded, ssh exits first, or the link is not up in time. */
  ready(): Promise<void>;
  /** Kills ssh. Closing the tunnel is what revokes the sandbox's route to the model (S2). */
  close(): void;
  /** A terminal in the sandbox, as ssh -t with this run's identity (P19.5 step 6). Its stdio is the caller's; ssh forwards resizes. */
  shell(command: string): ChildProcess;
}

export interface TunnelInput {
  /** The run dir (0700). The pipes, the agent socket and the owner record live here. */
  dir: string;
  access: SshAccess;
  key: EphemeralKey;
  socketPath: string;
  settings: TunnelSettings;
}

const env = () => ({ PATH: process.env.PATH ?? '' });

/** Starts an agent, loads the key into it, then starts ssh. The pids are recorded in the run dir for a later sweep (P19.1 D4). */
export async function openTunnel(input: TunnelInput): Promise<Tunnel> {
  const { dir, access, key, settings: s } = input;
  const paths: TunnelPaths = {
    key: join(dir, 'ssh-key'),
    pub: join(dir, 'ssh-pub'),
    cert: join(dir, 'ssh-cert'),
    known: join(dir, 'ssh-known'),
    agent: join(dir, 'agent.sock'),
    control: join(dir, 'cm'),
  };
  const pipes = [paths.key];
  const files = [paths.pub, paths.cert, paths.known];
  await Promise.all(pipes.map((p) => run('mkfifo', ['-m', '600', p])));

  const agent = spawn(s.AGENTBASE_SSH_AGENT, ['-D', '-a', paths.agent], { env: env(), stdio: 'ignore' });
  const agentDone = new Promise<void>((resolve) => {
    agent.once('error', () => resolve());
    agent.once('exit', () => resolve());
  });

  const feed = (path: string, text: string) =>
    open(path, 'w')
      .then(async (f) => {
        try {
          await f.writeFile(text);
        } finally {
          await f.close();
        }
      })
      .catch(() => undefined);

  // Wait for the agent's socket, then load the key from its pipe. ssh-add takes the key from the pipe; the pipe is then removed.
  const loaded = (async () => {
    const deadline = Date.now() + s.AGENTBASE_TUNNEL_READY_SECONDS * 1000;
    while (!existsSync(paths.agent)) {
      if (Date.now() >= deadline) throw new Error('the ssh agent did not start');
      await sleep(s.AGENTBASE_TUNNEL_POLL_MS);
    }
    const adding = feed(paths.key, key.privatePem);
    await run(s.AGENTBASE_SSH_ADD, [paths.key], { env: { ...env(), SSH_AUTH_SOCK: paths.agent } });
    await adding;
    await writeFile(paths.pub, `${key.publicKey}\n`, { mode: 0o600 });
    await writeFile(paths.cert, `${access.certificate}\n`, { mode: 0o600 });
    await writeFile(paths.known, `${access.knownHostsLine}\n`, { mode: 0o600 });
  })();
  loaded.catch(() => undefined);

  let sshProc: ChildProcess | undefined;
  let gone = false;
  const ended = new Promise<number | null>((resolve) => {
    // The ssh process starts only after the key is in the agent, so its first authentication can use it.
    loaded.then(
      () => {
        const proc = spawn(s.AGENTBASE_SSH, sshArgs({ access, paths, settings: s, command: relayCommand(s) }), {
          env: env(),
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        sshProc = proc;
        proc.once('error', () => resolve(null));
        proc.once('close', (code) => resolve(code));
        // A malformed frame or a broken channel ends ssh: the run's model path is then gone (S4).
        bridge({ from: proc.stdout!, to: proc.stdin!, socketPath: input.socketPath, maxPayload: s.AGENTBASE_TUNNEL_FRAME_BYTES }).catch(() =>
          proc.kill('SIGTERM'),
        );
        void recordPids(dir, sshProc.pid, agent.pid);
      },
      () => resolve(null),
    );
  });

  // Resolves once ssh is gone (or never started) and the agent, the pipes, the files and the socket are removed.
  const exited = ended.then(async (code) => {
    gone = true;
    sshProc?.kill('SIGTERM');
    agent.kill('SIGTERM');
    await agentDone;
    // A writer still waiting for a reader that never came is released by opening its pipe for reading.
    await Promise.all(
      [...pipes, ...files, paths.agent, paths.control].map(async (p) => {
        await open(p, constants.O_RDONLY | constants.O_NONBLOCK).then((f) => f.close(), () => undefined);
        await rm(p, { force: true });
      }),
    );
    return code;
  });

  return {
    exited,
    async ready() {
      await loaded;
      // The shared socket appears once the relay's ssh has authenticated, so the terminal never starts its own handshake.
      const deadline = Date.now() + s.AGENTBASE_TUNNEL_READY_SECONDS * 1000;
      while (!existsSync(paths.control)) {
        if (gone) throw new Error('ssh exited, so the tunnel is down');
        if (Date.now() >= deadline) throw new Error(`the tunnel was not up in ${s.AGENTBASE_TUNNEL_READY_SECONDS}s`);
        await sleep(s.AGENTBASE_TUNNEL_POLL_MS);
      }
    },
    close() {
      if (!gone) sshProc?.kill('SIGTERM');
    },
    shell(command) {
      return spawn(s.AGENTBASE_SSH, sshArgs({ access, paths, settings: s, command, tty: true }), { env: env(), stdio: 'inherit' });
    },
  };
}

async function recordPids(dir: string, ssh: number | undefined, agent: number | undefined): Promise<void> {
  const file = join(dir, 'owner.json');
  const owner = OwnerSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  await writeFile(file, JSON.stringify({ ...owner, ssh, agent }), { mode: 0o600 });
}
