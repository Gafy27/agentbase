// InstaBox (P19.3). Its SDK gives SSH access with a certificate (`sshCredentials`), so the session's channel is the SSH tunnel. The SDK
// has no pty, so the terminal is `ssh -t` on this computer's own terminal. Every call takes the key it is given; nothing is read from
// the environment.

import { Sandbox } from '@insforge/instabox-sdk';
import type { Config } from '../../local/config.ts';
import { MachineName, type OpenInput, type Provider, type Session } from '../../local/provider.ts';
import { ephemeralKey, openTunnel, SshAccess } from '../../local/tunnel.ts';

/** How the session gets its SSH access: the provider's certificate for this run's public key. */
export type SshCertFor = (id: string, publicKey: string) => Promise<SshAccess>;

/**
 * The session for an SSH provider: a per-run key, the provider's certificate, and the tunnel. The terminal is `ssh -t` with this run's
 * identity, and it uses this computer's terminal (the `io` argument is not needed).
 */
export const sshOpen =
  (sshCertFor: SshCertFor) =>
  async (id: string, input: OpenInput): Promise<Session> => {
    const key = ephemeralKey(`agentbase-${input.name}`);
    const access = await sshCertFor(id, key.publicKey);
    const tunnel = await openTunnel({ dir: input.dir, access, key, socketPath: input.socketPath, settings: input.settings });
    return {
      ready: () => tunnel.ready(),
      exited: tunnel.exited,
      close: () => tunnel.close(),
      async terminal(command) {
        const proc = tunnel.shell(command);
        const exited = new Promise<void>((resolve) => proc.once('close', () => resolve()));
        return {
          exited,
          async resize() {
            // ssh -t follows this terminal's size itself.
          },
          async kill() {
            proc.kill('SIGTERM');
          },
        };
      },
    };
  };

export function instaboxProvider(apiKey: string, cfg: Pick<Config, 'AGENTBASE_SANDBOX_PREFIX' | 'AGENTBASE_INSTABOX_TEMPLATE'>): Provider {
  const prefix = cfg.AGENTBASE_SANDBOX_PREFIX;
  const attach = (id: string, resume: boolean) => Sandbox.connect(id, { apiKey, resume });
  const sshCert: SshCertFor = async (id, publicKey) => {
    const creds = await (await attach(id, true)).sshCredentials(publicKey);
    return SshAccess.parse({
      host: creds.host,
      port: creds.port,
      username: creds.username,
      certificate: creds.certificate,
      knownHostsLine: creds.knownHostsLine,
    });
  };
  return {
    async create(name) {
      const box = await Sandbox.create(cfg.AGENTBASE_INSTABOX_TEMPLATE, { apiKey, name: `${prefix}${MachineName.parse(name)}` });
      return box.sandboxId;
    },
    async resume(id) {
      await attach(id, true);
    },
    async pause(id) {
      await (await attach(id, false)).pause();
    },
    async destroy(id) {
      await Sandbox.kill(id, { apiKey });
    },
    async list() {
      return (await Sandbox.list({ apiKey }))
        .filter((s) => s.name.startsWith(prefix))
        .map((s) => ({ id: s.sandboxId, name: s.name.slice(prefix.length) }));
    },
    async upload(id, localDir, remoteDir) {
      await (await attach(id, false)).files.upload(localDir, remoteDir, { git: false });
    },
    async exec(id, command) {
      // Streamed, so a long output is not cut at the SDK's buffered-result cap.
      let out = '';
      await (await attach(id, false)).commands.run(command, { onStdout: (chunk) => void (out += chunk) });
      return out;
    },
    open: sshOpen(sshCert),
  };
}
