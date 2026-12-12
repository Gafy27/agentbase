// Claude Code in an InstaBox sandbox, in this terminal: `npm run claude -- <sandbox-name>` (P18.2). The server builds the launch: it
// checks the sandbox and the payer, makes the session, and returns the command with placeholders valid for one lease. This runs that command
// over SSH, renews the lease while it runs, and ends the session when it exits. The ssh client shares this terminal's input and output, so
// Claude Code's screen, keys and resizing are the real ones. The key files are deleted when the session ends.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Sandbox } from "@insforge/instabox-sdk";
import { z } from "zod";
import { ClaudeSessionStart } from "../storage/entities.ts";
import { api, send } from "./api.ts";
import { describeError } from "./config.ts";

const Env = z.object({ INSTABOX_API_KEY: z.string().min(1) });
const Args = z.tuple([z.string().min(1)]);
/** How long the certificate lasts: the session's length, not more. */
const TTL_SECONDS = 3600;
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
export async function openSshSession(sandboxId: string, apiKey: string, remote: string): Promise<number> {
  const sandbox = await Sandbox.connect(sandboxId, { apiKey });
  const dir = mkdtempSync(join(tmpdir(), "agentbase-claude-"));
  try {
    const key = join(dir, "id");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "agentbase", "-f", key]);
    const creds = await sandbox.sshCredentials(readFileSync(`${key}.pub`, "utf8"), { ttlSeconds: TTL_SECONDS });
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
 * D8: runs the session's command with `ssh`, renewing its lease every third of the lease. It ends the session once on every exit path:
 * the command exits, `ssh` fails, or a signal arrives (the end is awaited before exit). A failed end is one redacted line; the server's
 * sweep ends the session when its lease runs out.
 */
export async function runSession(start: ClaudeSessionStart, ssh: (command: string) => Promise<number>): Promise<number> {
  const path = `/claude-session/${start.messageId}`;
  const beat = setInterval(() => void send("POST", `${path}/renew`).catch(() => undefined), (start.leaseSeconds * 1000) / 3);
  let ended = false;
  const end = async () => {
    if (ended) return;
    ended = true;
    clearInterval(beat);
    const res = await send("POST", `${path}/end`).catch(() => undefined);
    if (!res?.ok) console.error(`could not end the session${res ? ` (HTTP ${res.status})` : ""}: the server ends it when its lease runs out`);
  };
  const onSignal = () => void end().then(() => process.exit(1));
  for (const signal of SIGNALS) process.on(signal, onSignal);
  try {
    return await ssh(start.command);
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
    await end();
  }
}

export async function main(argv: string[]): Promise<number> {
  const args = Args.safeParse(argv);
  if (!args.success) throw new Error("usage: npm run claude -- <sandbox-name>");
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("npm run claude needs an interactive terminal");
  const apiKey = Env.parse(process.env).INSTABOX_API_KEY;
  const [name] = args.data;
  const start = await api("POST", `/sandboxes/${encodeURIComponent(name)}/claude-session`, ClaudeSessionStart, { body: {} });
  console.error(`session ${start.sessionId} on sandbox ${name}`);
  for (const notice of start.notices) console.error(`  ${notice}`);
  return runSession(start, (command) => openSshSession(start.sandboxId, apiKey, command));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(describeError(err));
      process.exitCode = 1;
    },
  );
}
