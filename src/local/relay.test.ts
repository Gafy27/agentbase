import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { chunks, encodeFrame, type Frame, frameReader } from './relay/frame.ts';
import { bridge, stageRelay } from './relay/local.ts';

const MAX = 16; // small, so the splitting into frames is exercised
const SANDBOX = new URL('./relay/sandbox.ts', import.meta.url).pathname;

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'agentbase-relay-'));
}

/** A model socket: every connection is recorded, and `onConn` decides what it does. */
async function model(dir: string, onConn: (s: Socket) => void) {
  const path = join(dir, 'model.sock');
  const socks: Socket[] = [];
  const closed = { n: 0 };
  const server: Server = createServer((s) => {
    socks.push(s);
    s.on('error', () => undefined);
    s.on('close', () => closed.n++);
    onConn(s);
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return {
    path,
    socks,
    closed,
    async stop() {
      for (const s of socks) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const echo = (s: Socket) => s.on('data', (c) => s.write(c));

/** The host side with a fake channel: `send` writes frames in, and `frames` collects what the bridge writes out. */
function harness(socketPath: string) {
  const from = new PassThrough();
  const to = new PassThrough();
  const frames: Frame[] = [];
  const read = frameReader(MAX);
  to.on('data', (c: Buffer) => frames.push(...read(c)));
  const done = bridge({ from, to, socketPath, maxPayload: MAX });
  const send = (frame: Frame) => from.write(encodeFrame(frame, MAX));
  return { from, frames, send, done };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

const dataOf = (frames: Frame[], id: number) =>
  Buffer.concat(frames.flatMap((f) => (f.kind === 'data' && f.id === id ? [f.payload] : []))).toString();

test('a frame round-trips, whether the bytes arrive whole or one at a time', () => {
  const sent: Frame[] = [
    { kind: 'open', id: 1 },
    { kind: 'data', id: 1, payload: Buffer.from('hello') },
    { kind: 'data', id: 2, payload: Buffer.alloc(0) },
    { kind: 'close', id: 1 },
  ];
  const wire = Buffer.concat(sent.map((f) => encodeFrame(f, MAX)));

  const whole = frameReader(MAX)(wire);
  assert.deepEqual(whole, sent);

  const read = frameReader(MAX);
  const piecewise: Frame[] = [];
  for (const byte of wire) piecewise.push(...read(Buffer.from([byte])));
  assert.deepEqual(piecewise, sent);
});

test('the reader refuses a bad length, an unknown kind, connection id 0, a payload on open, and an oversize frame', () => {
  const frame = (length: number, kind: number, id: number, payload = Buffer.alloc(0)) => {
    const head = Buffer.alloc(9);
    head.writeUInt32BE(length, 0);
    head.writeUInt8(kind, 4);
    head.writeUInt32BE(id, 5);
    return Buffer.concat([head, payload]);
  };
  const refused = [
    frame(2, 1, 1).subarray(0, 4 + 2),
    frame(MAX + 6, 2, 1),
    frame(5, 9, 1),
    frame(5, 1, 0),
    frame(6, 1, 1, Buffer.from('x')),
  ];
  for (const bytes of refused) assert.throws(() => frameReader(MAX)(bytes));
  assert.throws(() => encodeFrame({ kind: 'data', id: 1, payload: Buffer.alloc(MAX + 1) }, MAX), /over the 16-byte limit/);
});

test('two connections at once are kept apart by their ids', async () => {
  const dir = await scratch();
  const m = await model(dir, (s) => s.on('data', (c) => s.write(`echo:${c}`)));
  const h = harness(m.path);
  try {
    h.send({ kind: 'open', id: 1 });
    h.send({ kind: 'open', id: 2 });
    await until(() => m.socks.length === 2, 'two model connections');
    h.send({ kind: 'data', id: 1, payload: Buffer.from('one') });
    h.send({ kind: 'data', id: 2, payload: Buffer.from('two') });
    await until(() => dataOf(h.frames, 1).length >= 8 && dataOf(h.frames, 2).length >= 8, 'both replies');
    assert.equal(dataOf(h.frames, 1), 'echo:one');
    assert.equal(dataOf(h.frames, 2), 'echo:two');
  } finally {
    h.from.end();
    await h.done;
    await m.stop();
  }
});

test('a close from the sandbox ends only its connection, and sends nothing back for it', async () => {
  const dir = await scratch();
  const m = await model(dir, echo);
  const h = harness(m.path);
  try {
    h.send({ kind: 'open', id: 1 });
    h.send({ kind: 'open', id: 2 });
    await until(() => m.socks.length === 2, 'two model connections');
    h.send({ kind: 'close', id: 1 });
    await until(() => m.closed.n === 1, 'the first model connection to close');
    h.send({ kind: 'data', id: 2, payload: Buffer.from('still-open') });
    await until(() => dataOf(h.frames, 2) === 'still-open', 'the second connection to answer');
    assert.equal(h.frames.some((f) => f.kind === 'close' && f.id === 1), false, 'no close frame back for id 1');
  } finally {
    h.from.end();
    await h.done;
    await m.stop();
  }
});

test('a close from the model side sends one close frame to the sandbox', async () => {
  const dir = await scratch();
  const m = await model(dir, (s) => s.end('bye'));
  const h = harness(m.path);
  try {
    h.send({ kind: 'open', id: 1 });
    await until(() => h.frames.some((f) => f.kind === 'close'), 'a close frame');
    assert.equal(dataOf(h.frames, 1), 'bye');
    assert.equal(h.frames.filter((f) => f.kind === 'close').length, 1);
  } finally {
    h.from.end();
    await h.done;
    await m.stop();
  }
});

test('when the channel ends, every connection closes and the bridge resolves', async () => {
  const dir = await scratch();
  const m = await model(dir, echo);
  const h = harness(m.path);
  try {
    h.send({ kind: 'open', id: 1 });
    h.send({ kind: 'open', id: 2 });
    await until(() => m.socks.length === 2, 'two model connections');
    h.from.end();
    await h.done;
    await until(() => m.closed.n === 2, 'both model connections to close');
  } finally {
    await m.stop();
  }
});

test('a malformed frame from the sandbox closes every connection and fails the bridge', async () => {
  const dir = await scratch();
  const m = await model(dir, echo);
  const h = harness(m.path);
  try {
    h.send({ kind: 'open', id: 1 });
    await until(() => m.socks.length === 1, 'a model connection');
    h.from.write(Buffer.from([0, 0, 0, 2, 1, 0, 0, 0, 1]));
    await assert.rejects(h.done);
    await until(() => m.closed.n === 1, 'the model connection to close');
  } finally {
    await m.stop();
  }
});

/** A free loopback port: listen on 0, read the port, close. */
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address() as AddressInfo;
  await new Promise((resolve) => s.close(resolve));
  return port;
}

async function connectWhenUp(port: number): Promise<Socket> {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const c = createConnection({ port, host: '127.0.0.1' }, () => resolve(c));
        c.once('error', reject);
      });
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await sleep(20);
    }
  }
}

function exitOf(child: ReturnType<typeof spawn>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    let stderr = '';
    child.stderr!.on('data', (c: Buffer) => (stderr += c));
    child.once('exit', (code) => resolve({ code, stderr }));
  });
}

test('the sandbox relay carries a TCP request to the model socket and back, and stops when its stdin ends', async () => {
  const dir = await scratch();
  const m = await model(dir, echo);
  const port = await freePort();
  const child = spawn(process.execPath, [SANDBOX, String(port), String(MAX)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = exitOf(child);
  const done = bridge({ from: child.stdout as Readable, to: child.stdin!, socketPath: m.path, maxPayload: MAX });
  try {
    const client = await connectWhenUp(port);
    const sent = 'a request longer than one frame';
    let got = '';
    client.on('data', (c) => (got += c));
    client.write(sent);
    await until(() => got.length >= sent.length, 'the echo');
    assert.equal(got, sent);
    client.destroy();
    child.stdin!.end();
    await done;
    assert.equal((await exit).code, 0, 'the relay exits cleanly when its channel ends');
  } finally {
    child.kill('SIGKILL');
    await m.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the sandbox relay refuses a malformed frame and exits with an error', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [SANDBOX, String(port), String(MAX)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = exitOf(child);
  child.stdin!.write(Buffer.from([0, 0, 0, 2, 1, 0, 0, 0, 1]));
  const { code, stderr } = await exit;
  assert.equal(code, 2);
  assert.match(stderr, /relay: /);
});

test('the sandbox relay refuses an open frame from the host', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [SANDBOX, String(port), String(MAX)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = exitOf(child);
  child.stdin!.write(encodeFrame({ kind: 'open', id: 1 }, MAX));
  const { code, stderr } = await exit;
  assert.equal(code, 2);
  assert.match(stderr, /no open frames/);
});

test('the staged relay runs from its own directory, with no package beside it', async () => {
  const stage = await scratch();
  await stageRelay(stage);
  assert.equal(existsSync(join(stage, 'node_modules')), false);
  const port = await freePort();
  const child = spawn(process.execPath, [join(stage, 'sandbox.ts'), String(port), String(MAX)], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = exitOf(child);
  try {
    const first = new Promise<Frame>((resolve) => {
      const read = frameReader(MAX);
      child.stdout!.once('data', (c: Buffer) => resolve(read(c)[0]!));
    });
    const client = await connectWhenUp(port);
    assert.deepEqual(await first, { kind: 'open', id: 1 });
    client.destroy();
    child.stdin!.end();
    assert.equal((await exit).code, 0);
  } finally {
    child.kill('SIGKILL');
    await rm(stage, { recursive: true, force: true });
  }
});

test('chunks split bytes into pieces of at most the limit, and keep them whole', () => {
  const bytes = Buffer.from('abcdefghijklmnopqrstuvwxyz');
  const parts = chunks(bytes, MAX);
  assert.deepEqual(parts.map((p) => p.length), [16, 10]);
  assert.equal(Buffer.concat(parts).toString(), bytes.toString());
});
