// The host side of the relay (P19.3). It reads the channel's frames, opens a unix-socket connection to the run's model socket for
// each new id, and carries the bytes both ways. The channel is one ssh exec process, so a dead channel closes every connection
// and fails the run (S4). Nothing here listens on this machine.

import { copyFile, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { chunks, encodeFrame, type Frame, frameReader } from './frame.ts';

export interface BridgeInput {
  /** The channel's output: the sandbox relay's stdout, as seen by ssh. */
  from: Readable;
  /** The channel's input: the sandbox relay's stdin. */
  to: Writable;
  socketPath: string;
  maxPayload: number;
}

/** Carries each connection of the channel to the model socket. Resolves when the channel ends, after every connection is closed. Rejects on a malformed frame or a broken pipe, after closing every connection. */
export function bridge({ from, to, socketPath, maxPayload }: BridgeInput): Promise<void> {
  return new Promise((resolve, reject) => {
    const conns = new Map<number, Socket>();
    const read = frameReader(maxPayload);
    const send = (frame: Frame) => void to.write(encodeFrame(frame, maxPayload));

    const closeAll = () => {
      const socks = [...conns.values()];
      conns.clear();
      for (const sock of socks) sock.destroy();
    };
    const fail = (err: unknown) => {
      closeAll();
      reject(err);
    };

    const open = (id: number) => {
      const sock = createConnection(socketPath);
      conns.set(id, sock);
      sock.on('data', (chunk) => {
        for (const payload of chunks(chunk, maxPayload)) send({ kind: 'data', id, payload });
      });
      // A socket that fails connects, errors, and closes; the close frame below tells the sandbox side the connection is over.
      sock.on('error', () => undefined);
      sock.on('close', () => {
        if (conns.delete(id)) send({ kind: 'close', id });
      });
    };

    from.on('data', (chunk: Buffer) => {
      let frames: Frame[];
      try {
        frames = read(chunk);
      } catch (err) {
        fail(err);
        return;
      }
      for (const frame of frames) {
        if (frame.kind === 'open') {
          if (conns.has(frame.id)) {
            fail(new Error(`the relay opened connection ${frame.id} twice`));
            return;
          }
          open(frame.id);
        } else if (frame.kind === 'data') {
          conns.get(frame.id)?.write(frame.payload);
        } else {
          const sock = conns.get(frame.id);
          if (sock) {
            conns.delete(frame.id);
            sock.destroy();
          }
        }
      }
    });
    from.on('error', fail);
    to.on('error', fail);
    from.on('close', () => {
      closeAll();
      resolve();
    });
  });
}

/** The files the sandbox relay needs, copied into `dir`: its two modules and a package.json that makes them ESM. Nothing is installed in the sandbox. */
export async function stageRelay(dir: string): Promise<void> {
  for (const name of ['frame.ts', 'sandbox.ts']) await copyFile(new URL(name, import.meta.url), join(dir, name));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}\n');
}

/** The remote command that starts the sandbox relay on the channel. `lines` makes its stdout base64 lines, for a text-only channel (E2B). */
export function relayCommand(
  s: { AGENTBASE_TUNNEL_RELAY_DIR: string; AGENTBASE_TUNNEL_PORT: number; AGENTBASE_TUNNEL_FRAME_BYTES: number },
  opts: { lines?: boolean } = {},
): string {
  const base = `node ${s.AGENTBASE_TUNNEL_RELAY_DIR}/sandbox.ts ${s.AGENTBASE_TUNNEL_PORT} ${s.AGENTBASE_TUNNEL_FRAME_BYTES}`;
  return opts.lines ? `${base} lines` : base;
}

/**
 * Reads a text channel: each complete line is one frame's bytes in base64. The SDK hands over text in pieces that may end mid-line,
 * so the unfinished part waits for the next piece.
 */
export function lineDecoder(): (text: string) => Buffer[] {
  let pending = '';
  return (text) => {
    const parts = (pending + text).split('\n');
    pending = parts.pop() ?? '';
    return parts.filter((line) => line.length > 0).map((line) => Buffer.from(line, 'base64'));
  };
}
