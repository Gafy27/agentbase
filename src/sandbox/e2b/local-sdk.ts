// The real E2B SDK behind the E2BSdk interface (src/sandbox/e2b/local.ts). Only this file imports the `e2b` package for the provider.

import { Sandbox } from 'e2b';
import type { E2BBox, E2BSdk } from './local.ts';

/** The metadata key a sandbox's full name is kept under, since E2B sandboxes have no name field. */
export const NAME_KEY = 'agentbase_name';

export function e2bSdk(apiKey: string): E2BSdk {
  return {
    async create(template, name, timeoutMs) {
      const box = await Sandbox.create(template, { apiKey, timeoutMs, metadata: { [NAME_KEY]: name }, lifecycle: { onTimeout: 'pause' } });
      return box.sandboxId;
    },
    async connect(id, timeoutMs): Promise<E2BBox> {
      const box = await Sandbox.connect(id, { apiKey, timeoutMs });
      return {
        async exec(command) {
          return (await box.commands.run(command)).stdout;
        },
        async write(path, data) {
          await box.files.write(path, data);
        },
        async start(command, handlers) {
          // timeoutMs 0: the relay lives as long as the run. The SDK's default is 60 seconds, which ends a session about a minute in.
          const handle = await box.commands.run(command, { background: true, stdin: true, timeoutMs: 0, ...handlers });
          return {
            write: (data) => box.commands.sendStdin(handle.pid, data),
            kill: async () => {
              await handle.kill();
            },
            done: handle.wait().then(
              () => undefined,
              () => undefined,
            ),
          };
        },
        async pty(size, onData) {
          const pty = await box.pty.create({ cols: size.cols, rows: size.rows, onData, timeoutMs });
          return {
            write: (data) => box.pty.sendInput(pty.pid, data),
            resize: (next) => box.pty.resize(pty.pid, next),
            kill: async () => {
              await pty.kill();
            },
            done: pty.wait().then(
              () => undefined,
              () => undefined,
            ),
          };
        },
      };
    },
    async list() {
      const pages = Sandbox.list({ apiKey });
      const all = [];
      while (pages.hasNext) all.push(...(await pages.nextItems()));
      return all.map((s) => ({ id: s.sandboxId, name: s.metadata?.[NAME_KEY] }));
    },
    async pause(id) {
      await Sandbox.pause(id, { apiKey });
    },
    async kill(id) {
      await Sandbox.kill(id, { apiKey });
    },
  };
}
