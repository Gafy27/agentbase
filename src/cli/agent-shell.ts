// `agentbase <agent> <machine>` (claude, codex, grok, ...): an agent in one of the user's machines, in this terminal. The server starts the session and says
// how this terminal attaches (src/session/terminal.ts): `pty`, a websocket the server relays, or `ssh`, credentials the server issues for a
// key this CLI makes. The CLI holds no provider key and has no provider-specific code. Key files are deleted when an ssh attempt ends.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { z } from "zod";
import { SessionStart } from "../session/interactive.ts";
import { CLOSE_GONE, CLOSE_REFUSED, SshAttach } from "../session/terminal.ts";
import { api, ApiError } from "./api.ts";
import { CliError, describeError, settings } from "./config.ts";
import { resetTerminal } from "./terminal-modes.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/**
 * ssh's keepalive count: unanswered checks in a row before ssh gives up (its own default). The interval is config `timeouts.sshAliveSeconds`.
 * A sandbox that stops without closing the connection then ends ssh (255, a lost connection) instead of leaving it hung in raw mode.
 */
const SSH_ALIVE_COUNT = 3;
/** The exit code ssh gives when its own connection fails (not the remote command's). */
const SSH_CONNECTION_FAILED = 255;
/** The server answers 410 when the sandbox is gone. */
const GONE_STATUS = 410;
/** The WebSocket close code of a normal end. */
const CLOSE_NORMAL = 1000;
/** The terminal size when this terminal reports none. */
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
/** The ssh attempt's own files: a key this CLI makes, its certificate from the server (when it has one), and the host key it trusts. */
const KEY_FILE = "id";
const CERT_FILE = "id-cert.pub";
const KNOWN_HOSTS_FILE = "known_hosts";
const TMP_PREFIX = "agentbase-agent-";
/** The key each attempt makes: ed25519, no passphrase, labelled as this CLI's. */
const KEYGEN = "ssh-keygen";
const KEYGEN_ARGS = ["-q", "-t", "ed25519", "-N", "", "-C", "agentbase"];
const SSH = "ssh";

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  /** Seconds between keepalive checks (config `timeouts.sshAliveSeconds`). */
  aliveSeconds: number;
}

export interface SshFiles {
  key: string;
  /** The certificate the server signed for the key, when it signs one. */
  cert?: string;
  knownHosts: string;
}

/**
 * The ssh arguments for one command on the sandbox. It trusts only the host key the server pinned, and offers only this key: with the
 * certificate it also presents that, and without one the sandbox accepts the key itself.
 */
export function sshArgs(target: SshTarget, files: SshFiles, remote: string): string[] {
  return [
    "-t",
    "-p",
    String(target.port),
    "-i",
    files.key,
    ...(files.cert === undefined ? [] : ["-o", `CertificateFile=${files.cert}`]),
    "-o",
    `UserKnownHostsFile=${files.knownHosts}`,
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    `ServerAliveInterval=${target.aliveSeconds}`,
    "-o",
    `ServerAliveCountMax=${SSH_ALIVE_COUNT}`,
    `${target.username}@${target.host}`,
    remote,
  ];
}

/** How one attach ended: the remote command's exit, a dropped connection to reattach to, or a sandbox that is gone. */
type Attach = { kind: "ended"; code: number } | { kind: "lost" } | { kind: "gone" };

/** The pty category: a websocket to the server, with this terminal's input and output piped through it. */
function runPty(name: string, session: string): Promise<Attach> {
  const { url, token } = settings();
  const query = new URLSearchParams({
    name,
    session,
    cols: String(process.stdout.columns ?? DEFAULT_COLS),
    rows: String(process.stdout.rows ?? DEFAULT_ROWS),
  });
  const socket = new WebSocket(`${url.replace(/^http/, "ws")}/agent-session/terminal?${query}`, { headers: { authorization: `Bearer ${token}` } });
  const { stdin, stdout } = process;
  const raw = stdin.isTTY === true;
  let opened = false;
  const onInput = (chunk: Buffer) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(chunk);
  };
  const onResize = () => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "resize", cols: stdout.columns ?? DEFAULT_COLS, rows: stdout.rows ?? DEFAULT_ROWS }));
  };

  return new Promise<Attach>((resolve, reject) => {
    const cleanup = () => {
      stdin.off("data", onInput);
      stdout.off("resize", onResize);
      // The remote session's modes (mouse, paste, kitty, alternate screen) die with it: put this terminal back before it is used again.
      resetTerminal({ stdin, stdout });
    };
    socket.on("error", (err) => {
      // Before the connection opens, an error is a refusal (for example a bad token). After it, the close says what happened.
      if (!opened) reject(new CliError(`could not attach: ${describeError(err)}`));
    });
    socket.on("open", () => {
      opened = true;
      if (raw) stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", onInput);
      stdout.on("resize", onResize);
    });
    socket.on("message", (data: Buffer) => stdout.write(data));
    socket.on("close", (code, reason) => {
      cleanup();
      if (code === CLOSE_NORMAL) return resolve({ kind: "ended", code: 0 });
      if (code === CLOSE_GONE) return resolve({ kind: "gone" });
      if (code === CLOSE_REFUSED) {
        console.error(reason.toString());
        return resolve({ kind: "ended", code: 1 });
      }
      resolve({ kind: "lost" });
    });
  });
}

/** The ssh category: a fresh key for this attempt, its certificate from the server (when it signs one), and ssh with this terminal attached. */
async function runSsh(name: string, session: string): Promise<Attach> {
  const dir = mkdtempSync(join(tmpdir(), TMP_PREFIX));
  try {
    const key = join(dir, KEY_FILE);
    execFileSync(KEYGEN, [...KEYGEN_ARGS, "-f", key]);
    const attach = await api("POST", "/agent-session/ssh", SshAttach, {
      body: { name, session, publicKey: readFileSync(`${key}.pub`, "utf8") },
    }).catch((err: unknown) => {
      if (err instanceof ApiError && err.status === GONE_STATUS) return undefined;
      throw err;
    });
    if (!attach) return { kind: "gone" };
    const files: SshFiles = { key, knownHosts: join(dir, KNOWN_HOSTS_FILE) };
    if (attach.certificate !== undefined) {
      files.cert = join(dir, CERT_FILE);
      writeFileSync(files.cert, attach.certificate);
    }
    writeFileSync(files.knownHosts, `${attach.knownHostsLine}\n`);
    const target = { host: attach.host, port: attach.port, username: attach.username, aliveSeconds: settings().config.timeouts.sshAliveSeconds };
    const child = spawn(SSH, sshArgs(target, files, attach.command), { stdio: "inherit" });
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (exit) => resolve(exit ?? 1));
    });
    return code === SSH_CONNECTION_FAILED ? { kind: "lost" } : { kind: "ended", code };
  } finally {
    // ssh restores its own tty settings, but not the modes the remote session set, and a dropped connection never sends the resets.
    resetTerminal({ stdin: process.stdin, stdout: process.stdout });
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What the agent command starts with: the agent, the repo a new session works in, or the session to resume. */
export interface AttachOptions {
  agent?: string;
  /** Prints what the session connected or skipped (the notices), which is quiet by default. */
  verbose?: boolean;
  repo?: string;
  resume?: string;
}

/**
 * Starts the session on `name`, attaches to it, and ends it once on every exit path: the command exits, the attach fails, or a signal
 * arrives (the end is awaited before exit). A dropped connection reattaches to the session, which keeps running in its tmux session.
 */
export async function attach(name: string, options: AttachOptions = {}): Promise<number> {
  // `verbose` is this command's own: the server's body takes only what starts the session.
  const { verbose: _verbose, ...session } = options;
  const start = await api("POST", "/agent-session", SessionStart, { body: { name, ...session } });
  if (options.verbose) for (const notice of start.notices) console.error(`  ${notice}`);
  if (start.attach === null) throw new CliError(`there is no terminal path for ${start.provider} yet: the session is running on ${start.sandboxId}`);

  let ended: Promise<void> | undefined;
  const end = () => {
    ended ??= api("POST", "/agent-session/end", z.unknown(), { body: { name, session: start.session } }).then(
      () => undefined,
      (err: unknown) => console.error(`could not end the session cleanly: ${describeError(err)}`),
    );
    return ended;
  };
  const onSignal = () => {
    resetTerminal({ stdin: process.stdin, stdout: process.stdout });
    void end().then(() => process.exit(1));
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  try {
    for (;;) {
      const outcome = start.attach === "pty" ? await runPty(name, start.session) : await runSsh(name, start.session);
      if (outcome.kind === "ended") return outcome.code;
      if (outcome.kind === "gone") {
        console.error("the sandbox was removed (it sat idle too long), so this session is gone: start a new session");
        return 1;
      }
      console.error(`connection lost; reattaching to the session in ${settings().config.timeouts.reattachSeconds}s (Ctrl-C to stop)`);
      await new Promise((resolve) => setTimeout(resolve, settings().config.timeouts.reattachSeconds * 1000));
    }
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
    resetTerminal({ stdin: process.stdin, stdout: process.stdout });
    await end();
  }
}
