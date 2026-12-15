// The relay that runs in the sandbox (P19.3), started by the host's ssh as an exec channel: `node sandbox.ts <port> <maxPayload>`.
// It listens on the sandbox's loopback port for the agent. Each TCP connection gets an id: its bytes go out on stdout as frames,
// and frames in on stdin go to their connection. It stops when stdin ends (the channel is gone) or a frame is malformed (fail closed).
// Its log goes to stderr only, because stdout is the channel.

import { createServer, type Server, type Socket } from 'node:net';
import { resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { chunks, encodeFrame, type Frame, frameReader } from './frame.ts';

export interface RelayInput {
  port: number;
  maxPayload: number;
  stdin: Readable;
  stdout: Writable;
  /** Writes each frame as one line of base64, for a channel that only carries text (E2B's stdout). stdin is always raw bytes. */
  lines?: boolean;
}

/** Runs until stdin ends (resolves) or a frame is malformed or the port cannot be bound (rejects). Every connection is closed either way. */
export function runRelay({ port, maxPayload, stdin, stdout, lines = false }: RelayInput): Promise<void> {
  return new Promise((resolveRun, reject) => {
    const conns = new Map<number, Socket>();
    let last = 0;
    const read = frameReader(maxPayload);
    const send = (frame: Frame) => {
      const bytes = encodeFrame(frame, maxPayload);
      void stdout.write(lines ? `${bytes.toString('base64')}\n` : bytes);
    };

    const closeAll = () => {
      const socks = [...conns.values()];
      conns.clear();
      for (const sock of socks) sock.destroy();
    };
    const fail = (err: unknown) => {
      closeAll();
      server.close();
      reject(err);
    };

    const server: Server = createServer((sock) => {
      const id = ++last;
      conns.set(id, sock);
      send({ kind: 'open', id });
      sock.on('data', (chunk) => {
        for (const payload of chunks(chunk, maxPayload)) send({ kind: 'data', id, payload });
      });
      sock.on('error', () => sock.destroy());
      sock.on('close', () => {
        // A connection the host closed was already removed, so no close frame goes back for it.
        if (conns.delete(id)) send({ kind: 'close', id });
      });
    });
    server.once('error', fail);

    stdin.on('data', (chunk: Buffer) => {
      let frames: Frame[];
      try {
        frames = read(chunk);
      } catch (err) {
        fail(err);
        return;
      }
      for (const frame of frames) {
        if (frame.kind === 'open') {
          fail(new Error('the relay takes no open frames from the host'));
          return;
        }
        const sock = conns.get(frame.id);
        if (frame.kind === 'data') {
          sock?.write(frame.payload);
        } else if (sock) {
          conns.delete(frame.id);
          sock.destroy();
        }
      }
    });
    stdin.on('error', fail);
    stdin.on('close', () => {
      closeAll();
      server.close();
      resolveRun();
    });

    server.listen(port, '127.0.0.1');
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Both arguments are whole numbers in range: a bad command line stops the relay before it listens.
  const whole = (text: string | undefined, min: number, max: number, name: string): number => {
    const n = Number(text);
    if (!/^\d+$/.test(text ?? '') || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const port = whole(process.argv[2], 1, 65535, 'port');
  const maxPayload = whole(process.argv[3], 1, Number.MAX_SAFE_INTEGER, 'maxPayload');
  if (process.argv[4] !== undefined && process.argv[4] !== 'lines') throw new Error(`the only mode is lines, got ${process.argv[4]}`);
  runRelay({ port, maxPayload, stdin: process.stdin, stdout: process.stdout, lines: process.argv[4] === 'lines' }).catch((err: Error) => {
    process.stderr.write(`relay: ${err.message}\n`);
    process.exit(2);
  });
}
