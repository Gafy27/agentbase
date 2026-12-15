import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { loadConfig, type Config } from '../../local/config.ts';
import { runRelay } from '../../local/relay/sandbox.ts';
import { lineDecoder } from '../../local/relay/local.ts';
import type { Size } from '../../local/provider.ts';
import { e2bProvider, type E2BBox, type E2BPty, type E2BProc, type E2BSdk } from './local.ts';

/** A fake E2B SDK. `start` runs the real sandbox relay in this process, and its stdout comes back as text in small pieces, as the SDK gives it. */
function fakeSdk() {
  const calls: string[] = [];
  const created: { template: string; name: string }[] = [];
  const files = new Map<string, Uint8Array>();
  const ptys: FakePty[] = [];
  const started: string[] = [];
  const existing: { id: string; name?: string }[] = [];

  const box: E2BBox = {
    async exec(command) {
      calls.push(`exec ${command}`);
      return '';
    },
    async write(path, data) {
      files.set(path, data);
    },
    async start(command, handlers) {
      started.push(command);
      const relayPort = Number(/sandbox\.ts (\d+) \d+ lines/.exec(command)![1]);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      // Text pieces of seven characters, so the decoder must join lines across pieces.
      stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (let i = 0; i < text.length; i += 7) handlers.onStdout(text.slice(i, i + 7));
      });
      const relay = runRelay({ port: relayPort, maxPayload: 65536, stdin, stdout, lines: true });
      const proc: E2BProc = {
        async write(data) {
          stdin.write(data);
        },
        async kill() {
          stdin.end();
        },
        done: relay.then(
          () => {
            stdout.end();
          },
          () => {
            stdout.end();
          },
        ),
      };
      return proc;
    },
    async pty(size, onData) {
      const pty = new FakePty(size, onData);
      ptys.push(pty);
      return pty;
    },
  };

  const sdk: E2BSdk = {
    async create(template, name) {
      created.push({ template, name });
      calls.push(`create ${name}`);
      return 'sbx-e2b-1';
    },
    async connect(id) {
      calls.push(`connect ${id}`);
      return box;
    },
    async list() {
      return existing;
    },
    async pause(id) {
      calls.push(`pause ${id}`);
    },
    async kill(id) {
      calls.push(`kill ${id}`);
    },
  };
  return { sdk, calls, created, files, ptys, started, existing };
}

class FakePty implements E2BPty {
  readonly input: string[] = [];
  readonly resized: Size[] = [];
  readonly done: Promise<void>;
  private finish!: () => void;
  readonly size: Size;
  readonly onData: (data: Uint8Array) => void;
  constructor(size: Size, onData: (data: Uint8Array) => void) {
    this.size = size;
    this.onData = onData;
    this.done = new Promise<void>((resolve) => (this.finish = resolve));
  }
  async write(data: Uint8Array) {
    this.input.push(Buffer.from(data).toString('utf8'));
  }
  async resize(size: Size) {
    this.resized.push(size);
  }
  async kill() {
    this.finish();
  }
  /** Stands for the shell ending on its own, as it does when claude exits. */
  end() {
    this.finish();
  }
}

async function setup(): Promise<{ cfg: Config; dir: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'agentbase-e2b-'));
  const port = 21000 + Math.floor(Math.random() * 20000);
  const cfg = loadConfig({ AGENTBASE_TUNNEL_PORT: String(port), AGENTBASE_TUNNEL_FRAME_BYTES: '4096', AGENTBASE_E2B_TIMEOUT_MINUTES: '60' });
  return { cfg, dir, done: () => rm(dir, { recursive: true, force: true }) };
}

test('create names the sandbox with the prefix and the template, and returns its id', async () => {
  const { cfg, done } = await setup();
  try {
    const fake = fakeSdk();
    const box = e2bProvider(fake.sdk, cfg);
    assert.equal(await box.create('dev'), 'sbx-e2b-1');
    assert.deepEqual(fake.created, [{ template: 'agentbase-node24', name: 'agentbase-dev' }]);
    await assert.rejects(box.create('Bad Name'), /invalid|regex|Invalid/i);
  } finally {
    await done();
  }
});

test('resume connects (which starts a paused sandbox), pause pauses it, and destroy kills it', async () => {
  const { cfg, done } = await setup();
  try {
    const fake = fakeSdk();
    const box = e2bProvider(fake.sdk, cfg);
    await box.resume('sbx-1');
    await box.pause('sbx-1');
    await box.destroy('sbx-1');
    assert.deepEqual(fake.calls, ['connect sbx-1', 'pause sbx-1', 'kill sbx-1']);
  } finally {
    await done();
  }
});

test('list returns only sandboxes whose name has the prefix, with the machine name', async () => {
  const { cfg, done } = await setup();
  try {
    const fake = fakeSdk();
    fake.existing.push({ id: 'a', name: 'agentbase-dev' }, { id: 'b', name: 'other-thing' }, { id: 'c' });
    assert.deepEqual(await e2bProvider(fake.sdk, cfg).list(), [{ id: 'a', name: 'dev' }]);
  } finally {
    await done();
  }
});

test('upload makes the directory and writes each file of the local folder', async () => {
  const { cfg, dir, done } = await setup();
  try {
    await mkdir(join(dir, 'relay'));
    await writeFile(join(dir, 'relay', 'frame.ts'), 'frame');
    await writeFile(join(dir, 'relay', 'sandbox.ts'), 'sandbox');
    const fake = fakeSdk();
    await e2bProvider(fake.sdk, cfg).upload('sbx-1', join(dir, 'relay'), '/tmp/agentbase-relay');
    assert.deepEqual(fake.calls, ['connect sbx-1', 'exec mkdir -p /tmp/agentbase-relay']);
    assert.equal(Buffer.from(fake.files.get('/tmp/agentbase-relay/frame.ts')!).toString(), 'frame');
    assert.equal(Buffer.from(fake.files.get('/tmp/agentbase-relay/sandbox.ts')!).toString(), 'sandbox');
  } finally {
    await done();
  }
});

test('the channel carries frames both ways through the relay, split into pieces of text, to the run\'s socket', async () => {
  const { cfg, dir, done } = await setup();
  const sockets: Socket[] = [];
  let model: Server | undefined;
  try {
    // The run's socket: it echoes what it receives, so a round trip proves both directions.
    const socketPath = join(dir, 'model.sock');
    model = createServer((sock) => {
      sockets.push(sock);
      sock.on('data', (chunk) => sock.write(chunk));
    });
    await new Promise<void>((resolve) => model!.listen(socketPath, resolve));

    const fake = fakeSdk();
    const session = await e2bProvider(fake.sdk, cfg).open('sbx-1', { name: 'dev', dir, socketPath, settings: cfg, log: () => undefined });
    await session.ready();
    assert.match(fake.started[0], new RegExp(`node ${cfg.AGENTBASE_TUNNEL_RELAY_DIR}/sandbox\\.ts ${cfg.AGENTBASE_TUNNEL_PORT} 4096 lines$`));

    // Claude Code's side: a connection to the relay's port in the sandbox.
    const claude = createConnection(cfg.AGENTBASE_TUNNEL_PORT, '127.0.0.1');
    await new Promise<void>((resolve) => claude.once('connect', resolve));
    const reply = new Promise<string>((resolve) => {
      let got = '';
      claude.on('data', (chunk) => {
        got += chunk.toString('utf8');
        if (got.length >= 'ping across the channel'.length) resolve(got);
      });
    });
    claude.write('ping across the channel');
    assert.equal(await reply, 'ping across the channel');

    claude.destroy();
    session.close();
    await session.exited;
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => (model ? model.close(() => resolve()) : resolve()));
    await done();
  }
});

test('the line decoder joins a line that arrives in pieces, and ignores empty lines', () => {
  const decode = lineDecoder();
  const encoded = Buffer.from('hello frame').toString('base64');
  assert.deepEqual(decode(encoded.slice(0, 4)), []);
  const out = decode(`${encoded.slice(4)}\n\n${Buffer.from('second').toString('base64')}\n`);
  assert.deepEqual(out.map((b) => b.toString('utf8')), ['hello frame', 'second']);
});

test('the terminal types the command, forwards input and resizes, and its end is the end of claude', async () => {
  const { cfg, dir, done } = await setup();
  try {
    const fake = fakeSdk();
    const session = await e2bProvider(fake.sdk, cfg).open('sbx-1', { name: 'dev', dir, socketPath: join(dir, 'x.sock'), settings: cfg, log: () => undefined });
    const input = new PassThrough();
    const output: Buffer[] = [];
    const sink = new PassThrough();
    sink.on('data', (chunk: Buffer) => output.push(chunk));
    const term = await session.terminal('claude --model m', { input, output: sink, size: { cols: 100, rows: 30 } });

    const pty = fake.ptys[0];
    assert.equal(pty.size.cols, 100);
    assert.equal(pty.input[0], 'claude --model m; exit\n', 'the command is typed first, then the shell exits after it');

    input.write('keys');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(pty.input[1], 'keys', 'keys go to the pty');

    pty.onData(Buffer.from('screen'));
    assert.equal(Buffer.concat(output).toString(), 'screen', 'pty output goes to the run');

    await term.resize({ cols: 120, rows: 40 });
    assert.deepEqual(pty.resized, [{ cols: 120, rows: 40 }]);

    let ended = false;
    void term.exited.then(() => (ended = true));
    pty.end();
    await term.exited;
    assert.equal(ended, true, 'claude ending ends the terminal');
    session.close();
    await session.exited;
  } finally {
    await done();
  }
});
