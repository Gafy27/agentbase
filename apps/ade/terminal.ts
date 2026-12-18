// A terminal in a sandbox, for one command. A provider with ssh credentials gets `ssh -t` on this computer's terminal; a provider with a pty
// gets its pty, relayed to this computer's terminal. A provider with neither is refused by name, and nothing else is tried.

import { spawn } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Config } from "../../src/config.ts";
import { attachKindOf, type SshCredentials } from "../../src/sandbox/attach.ts";
import type { Driver } from "../../src/sandbox/adapter.ts";
import { resetTerminal } from "../../src/cli/terminal-modes.ts";
import { makeRunDir } from "./lock.ts";
import { ephemeralKey } from "./ssh-key.ts";
import { adeDir } from "./state.ts";

const KEY_FILE = "id";
const CERT_FILE = "id-cert.pub";
const KNOWN_FILE = "known_hosts";
/** ssh's keepalive: the interval is config `timeouts.sshAliveSeconds`; unanswered checks in a row before ssh gives up. */
const SSH_ALIVE_SECONDS = Config.parse({}).timeouts.sshAliveSeconds;
const SSH_ALIVE_COUNT = 3;

/** The ssh argv for one command: this run's key (with its certificate, when the provider signs one), the pinned host key only, and the command as the remote command. */
export function sshArgs(creds: SshCredentials, paths: { key: string; cert?: string; known: string }, command: string): string[] {
  return [
    "-t",
    "-F", "none",
    "-p", String(creds.port),
    "-i", paths.key,
    "-o", "IdentitiesOnly=yes",
    ...(paths.cert === undefined ? [] : ["-o", `CertificateFile=${paths.cert}`]),
    "-o", `UserKnownHostsFile=${paths.known}`,
    "-o", "GlobalKnownHostsFile=/dev/null",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `ServerAliveInterval=${SSH_ALIVE_SECONDS}`,
    "-o", `ServerAliveCountMax=${SSH_ALIVE_COUNT}`,
    `${creds.username}@${creds.host}`,
    command,
  ];
}

/** Runs `command` in an ssh session on the sandbox and waits for it to end. The key lives in a 0700 run dir for the length of the session. */
async function sshTerminal(driver: Driver, id: string, command: string, ttlSeconds: number): Promise<void> {
  const key = ephemeralKey(`agentbase-ade-${id}`);
  const creds = await driver.sshCredentials!(id, key.publicKey, ttlSeconds);
  const dir = await makeRunDir(adeDir());
  const paths: { key: string; cert?: string; known: string } = { key: join(dir, KEY_FILE), known: join(dir, KNOWN_FILE) };
  try {
    await writeFile(paths.key, key.privatePem, { mode: 0o600 });
    if (creds.certificate !== undefined) {
      paths.cert = join(dir, CERT_FILE);
      await writeFile(paths.cert, creds.certificate, { mode: 0o600 });
    }
    await writeFile(paths.known, creds.knownHostsLine, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      const proc = spawn("ssh", sshArgs(creds, paths, command), { stdio: "inherit" });
      proc.once("error", reject);
      proc.once("close", () => resolve());
    });
  } finally {
    resetTerminal({ stdin: process.stdin, stdout: process.stdout });
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs `command` in the sandbox's pty, with this computer's keyboard and screen. Resizes are not followed in this first version. */
async function ptyTerminal(driver: Driver, id: string, command: string): Promise<void> {
  const size = { cols: process.stdout.columns ?? 80, rows: process.stdout.rows ?? 24 };
  const pty = await driver.openPty!(id, size, (chunk) => void process.stdout.write(chunk));
  const input = (chunk: Buffer) => void pty.write(new Uint8Array(chunk)).catch(() => undefined);
  const raw = process.stdin.isTTY;
  if (raw) process.stdin.setRawMode(true);
  process.stdin.on("data", input);
  await pty.write(new TextEncoder().encode(`${command}\n`));
  try {
    await pty.exited;
  } finally {
    process.stdin.off("data", input);
    resetTerminal({ stdin: process.stdin, stdout: process.stdout });
  }
}

/** Opens `command` in the sandbox's terminal, by the attach kind the provider has. Refuses a provider with neither. */
export async function openTerminal(driver: Driver, id: string, command: string, ttlSeconds: number): Promise<void> {
  const kind = attachKindOf(driver);
  if (kind === "ssh") return sshTerminal(driver, id, command, ttlSeconds);
  if (kind === "pty") return ptyTerminal(driver, id, command);
  throw new Error("this provider has no terminal this module can open");
}
