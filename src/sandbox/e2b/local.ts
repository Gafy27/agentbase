// E2B (P19.3 S3). E2B has no SSH to sandboxes, so the session's channel is the relay run as a streamed command: its stdin takes the
// frames from this computer, and its stdout returns them as base64 lines over E2B's API connection. The terminal is E2B's pty.
// The SDK is injected (E2BSdk), so the tests run with a fake; the real one is in e2b-sdk.ts. Every call takes the key it was given.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Writable, type Readable } from 'node:stream';
import type { Config } from '../../local/config.ts';
import { MachineName, type OpenInput, type Provider, type Session, type Size, type Terminal, type TerminalIO } from '../../local/provider.ts';
import { bridge, lineDecoder, relayCommand } from '../../local/relay/local.ts';

/** A running command with stdin open. `done` resolves when it has ended, however it ended. */
export interface E2BProc {
  write(data: Uint8Array): Promise<void>;
  kill(): Promise<void>;
  done: Promise<void>;
}

/** An E2B pty. `done` resolves when its shell has exited. */
export interface E2BPty {
  write(data: Uint8Array): Promise<void>;
  resize(size: Size): Promise<void>;
  kill(): Promise<void>;
  done: Promise<void>;
}

/** The part of one E2B sandbox this provider uses. */
export interface E2BBox {
  exec(command: string): Promise<string>;
  write(path: string, data: Uint8Array): Promise<void>;
  start(command: string, handlers: { onStdout: (text: string) => void; onStderr: (text: string) => void }): Promise<E2BProc>;
  pty(size: Size, onData: (data: Uint8Array) => void): Promise<E2BPty>;
}

/** The part of the E2B SDK this provider uses. Sandbox names are kept in metadata, since E2B has no names. */
export interface E2BSdk {
  create(template: string, name: string, timeoutMs: number): Promise<string>;
  /** Connects to a sandbox, starting it if it is paused. */
  connect(id: string, timeoutMs: number): Promise<E2BBox>;
  list(): Promise<{ id: string; name?: string }[]>;
  pause(id: string): Promise<void>;
  kill(id: string): Promise<void>;
}

export type E2BSettings = Pick<
  Config,
  'AGENTBASE_SANDBOX_PREFIX' | 'AGENTBASE_E2B_TEMPLATE' | 'AGENTBASE_E2B_TIMEOUT_MINUTES' | 'AGENTBASE_TUNNEL_RELAY_DIR'
>;

export function e2bProvider(sdk: E2BSdk, cfg: E2BSettings): Provider {
  const prefix = cfg.AGENTBASE_SANDBOX_PREFIX;
  const timeoutMs = cfg.AGENTBASE_E2B_TIMEOUT_MINUTES * 60_000;
  return {
    async create(name) {
      return sdk.create(cfg.AGENTBASE_E2B_TEMPLATE, `${prefix}${MachineName.parse(name)}`, timeoutMs);
    },
    async resume(id) {
      await sdk.connect(id, timeoutMs);
    },
    async pause(id) {
      await sdk.pause(id);
    },
    async destroy(id) {
      await sdk.kill(id);
    },
    async list() {
      return (await sdk.list())
        .filter((s): s is { id: string; name: string } => s.name?.startsWith(prefix) === true)
        .map((s) => ({ id: s.id, name: s.name.slice(prefix.length) }));
    },
    async upload(id, localDir, remoteDir) {
      const box = await sdk.connect(id, timeoutMs);
      await box.exec(`mkdir -p ${remoteDir}`);
      for (const file of await readdir(localDir)) {
        await box.write(`${remoteDir}/${file}`, await readFile(join(localDir, file)));
      }
    },
    async exec(id, command) {
      return (await sdk.connect(id, timeoutMs)).exec(command);
    },
    async open(id, input: OpenInput): Promise<Session> {
      const box = await sdk.connect(id, timeoutMs);
      return e2bSession(box, input);
    },
  };
}

async function e2bSession(box: E2BBox, input: OpenInput): Promise<Session> {
  // The channel's output is text, one base64 line per frame (lines mode of the relay). It is decoded into the bytes the bridge reads.
  const from = new PassThrough();
  const decode = lineDecoder();
  const proc = await box.start(relayCommand(input.settings, { lines: true }), {
    onStdout: (text) => {
      for (const bytes of decode(text)) from.write(bytes);
    },
    // The relay's own log (its stderr) goes to the machine's log, so a channel that ends can be explained.
    onStderr: (text) => input.log(`relay stderr: ${text.trim()}`),
  });
  // The frames go to the relay's stdin as raw bytes; a write that fails ends the channel.
  const to = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      proc.write(chunk).then(() => callback(), callback);
    },
  });
  const exited = proc.done.then(() => {
    from.end();
  });
  // A malformed frame or a broken write closes the channel, so the run's model path is gone (S4).
  bridge({ from, to, socketPath: input.socketPath, maxPayload: input.settings.AGENTBASE_TUNNEL_FRAME_BYTES }).catch(() => killQuietly(proc));

  return {
    ready: async () => undefined,
    exited,
    close() {
      void killQuietly(proc);
    },
    async terminal(command, io) {
      return startTerminal(box, command, io);
    },
  };
}

/** Kills a process whose sandbox may already be gone; a failed kill is not an error for the run. */
const killQuietly = (proc: E2BProc) => proc.kill().catch(() => undefined);

/**
 * The terminal is a pty in the sandbox's default shell. The agent's command is typed into it, followed by `exit`, so when the agent ends the
 * shell ends with it and the terminal's `exited` resolves. This computer's keys go to the pty as typed, and its output to the run's
 * output.
 */
async function startTerminal(box: E2BBox, command: string, io: TerminalIO): Promise<Terminal> {
  const pty = await box.pty(io.size, (data) => {
    io.output.write(Buffer.from(data));
  });
  // Raw mode, so keys reach the pty unchanged. Restored when the terminal ends.
  const input = io.input as Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => void };
  const raw = input.isTTY === true && typeof input.setRawMode === 'function';
  if (raw) input.setRawMode!(true);
  const onInput = (data: Buffer) => {
    void pty.write(data);
  };
  input.on('data', onInput);
  await pty.write(Buffer.from(`${command}; exit\n`));

  const exited = pty.done.then(() => {
    input.off('data', onInput);
    if (raw) input.setRawMode!(false);
    input.pause();
  });
  return {
    exited,
    resize: (size) => pty.resize(size),
    kill: () => pty.kill(),
  };
}
