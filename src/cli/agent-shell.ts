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
import { CliError, describeError } from "./config.ts";
import { settings } from "./servers.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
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
    `${target.username}@${target.host}`,
    remote,
  ];
}

/** How one attach ended: the remote command's exit, a dropped connection to reattach to, or a sandbox that is gone. `opened` says whether the connection got as far as open. */
type Attach = { kind: "ended"; code: number } | { kind: "lost"; opened: boolean } | { kind: "gone" };

/** The wait before reattach number `attempt` (from 0): the minimum, doubled each time, never past the maximum. */
export function reattachWaitSeconds(attempt: number, timeouts: { reattachMinSeconds: number; reattachMaxSeconds: number }): number {
  return Math.min(timeouts.reattachMaxSeconds, timeouts.reattachMinSeconds * 2 ** attempt);
}

/**
 * The pty category: a websocket to the server, with this terminal's input and output piped through it. A reconnect does not reject when
 * the server cannot be reached: the close says it was lost, and the loop in attach() waits and tries again.
 */
async function runPty(name: string, session: string, reconnecting: boolean): Promise<Attach> {
  const { url, token } = await settings();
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
      if (raw) stdin.setRawMode(false);
    };
    socket.on("error", (err) => {
      // Before the first connection opens, an error is a refusal (for example a bad token). After it, the close says what happened.
      if (!opened && !reconnecting) reject(new CliError(`could not attach: ${describeError(err)}`));
    });
    socket.on("open", () => {
      opened = true;
      if (raw) stdin.setRawMode(true);
      stdin.on("data", onInput);
      stdout.on("resize", onResize);
      // The server redraws the screen for the new size, so a reattach sends the size it has.
      onResize();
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
      resolve({ kind: "lost", opened });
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
    const child = spawn(SSH, sshArgs({ host: attach.host, port: attach.port, username: attach.username }, files, attach.command), { stdio: "inherit" });
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (exit) => resolve(exit ?? 1));
    });
    return code === SSH_CONNECTION_FAILED ? { kind: "lost", opened: false } : { kind: "ended", code };
  } finally {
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
  const onSignal = () => void end().then(() => process.exit(1));
  for (const signal of SIGNALS) process.on(signal, onSignal);
  // The outage: when it began, and how many reattaches have failed since. A connection that opened starts a new one.
  let outage: { since: number; attempt: number } | undefined;
  try {
    for (;;) {
      const outcome = start.attach === "pty" ? await runPty(name, start.session, outage !== undefined) : await runSsh(name, start.session);
      if (outcome.kind === "ended") return outcome.code;
      if (outcome.kind === "gone") {
        console.error("the sandbox was removed (it sat idle too long), so this session is gone: start a new session");
        return 1;
      }
      const { timeouts } = (await settings()).config;
      if (outage === undefined || outcome.opened) outage = { since: Date.now(), attempt: 0 };
      const wait = reattachWaitSeconds(outage.attempt, timeouts);
      if (Date.now() + wait * 1000 - outage.since > timeouts.reattachWindowSeconds * 1000) {
        console.error(`could not reattach within ${timeouts.reattachWindowSeconds}s; the session keeps running. Reattach with --resume ${start.session}`);
        return 1;
      }
      console.error(`connection lost; reattaching in ${wait}s (Ctrl-C to stop)`);
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      outage.attempt += 1;
    }
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
    await end();
  }
}
