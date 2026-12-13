// Claude Code in one of the user's InstaBox machines, in this terminal: `agentbase claude <machine>` (P18.2). The server places the login
// in the machine and returns the command (src/session/interactive.ts). This runs that command over ssh with this terminal attached, and
// tells the server when the session ends, so a refreshed login is read back. The key files are deleted when the session ends.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandbox } from "@insforge/instabox-sdk";
import { z } from "zod";
import { SessionStart } from "../session/interactive.ts";
import { api } from "./api.ts";
import { describeError, settings } from "./config.ts";

const Env = z.object({ INSTABOX_API_KEY: z.string().min(1) });
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export interface SshTarget {
  host: string;
  port: number;
  username: string;
}

export interface SshFiles {
  key: string;
  cert: string;
  knownHosts: string;
}

/** The ssh arguments for one command on the sandbox. It trusts only the gateway's certificate authority, and offers only this key. */
export function sshArgs(target: SshTarget, files: SshFiles, remote: string): string[] {
  return [
    "-t",
    "-p",
    String(target.port),
    "-i",
    files.key,
    "-o",
    `CertificateFile=${files.cert}`,
    "-o",
    `UserKnownHostsFile=${files.knownHosts}`,
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "IdentitiesOnly=yes",
    `${target.username}@${target.host}`,
    remote,
  ];
}

/** Runs `remote` on the sandbox with this terminal attached. Resolves with ssh's exit code. */
export async function openSshSession(sandboxId: string, apiKey: string, remote: string, certificateSeconds: number): Promise<number> {
  const sandbox = await Sandbox.connect(sandboxId, { apiKey });
  const dir = mkdtempSync(join(tmpdir(), "agentbase-claude-"));
  try {
    const key = join(dir, "id");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "agentbase", "-f", key]);
    const creds = await sandbox.sshCredentials(readFileSync(`${key}.pub`, "utf8"), { ttlSeconds: certificateSeconds });
    const files: SshFiles = { key, cert: join(dir, "id-cert.pub"), knownHosts: join(dir, "known_hosts") };
    writeFileSync(files.cert, creds.certificate);
    writeFileSync(files.knownHosts, `${creds.knownHostsLine}\n`);
    const child = spawn("ssh", sshArgs({ host: creds.host, port: creds.port, username: creds.username }, files, remote), { stdio: "inherit" });
    return await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Starts the session on `name`, runs it, and ends it once on every exit path: the command exits, ssh fails, or a signal arrives (the
 * end is awaited before exit). A failed end is one line; the stored login then stays as it was.
 */
/** What `claude` starts with: the repo a new session works in, or the session to resume. */
export interface AttachOptions {
  repo?: string;
  resume?: string;
}

export async function attach(name: string, options: AttachOptions = {}): Promise<number> {
  const { INSTABOX_API_KEY: apiKey } = Env.parse(process.env);
  const { config } = settings();
  const start = await api("POST", "/claude-session", SessionStart, { body: { name, ...options } });
  for (const notice of start.notices) console.error(`  ${notice}`);

  let ended: Promise<void> | undefined;
  const end = () => {
    ended ??= api("POST", "/claude-session/end", z.unknown(), { body: { name, session: start.session } }).then(
      () => undefined,
      (err: unknown) => console.error(`could not end the session cleanly: ${describeError(err)}`),
    );
    return ended;
  };
  const onSignal = () => void end().then(() => process.exit(1));
  for (const signal of SIGNALS) process.on(signal, onSignal);
  try {
    return await openSshSession(start.sandboxId, apiKey, start.command, config.timeouts.sshCertificateSeconds);
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
    await end();
  }
}
