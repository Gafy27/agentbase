// E2B (P3.1 D3, D4). CPU and memory are fixed per template build, so a sized spec names a template variant of its image.
// Pausing keeps memory; every exec renews the timeout, so auto-pause fires only after the worker stops polling (B-9).

import { readFileSync } from "node:fs";
import { NotFoundError, Sandbox, Template } from "e2b";
import { SandboxGoneError } from "../../ports.ts";
import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver } from "../adapter.ts";

/** The base image's Dockerfile (image/Dockerfile). E2B builds its template from it under the name the recipe gives. */
const DOCKERFILE = new URL("../../../image/Dockerfile", import.meta.url);

/** P8.1 D5: every call takes the key the worker opened for it; nothing is read from the environment. */
export function e2bDriver(cfg: Config, apiKey: string, base: string): Driver {
  const timeoutMs = cfg.timeouts.safetyNetMinutes * 60_000;
  const connect = (id: string) => Sandbox.connect(id, { apiKey, timeoutMs });
  return {
    async hasImage(name) {
      return Template.exists(name, { apiKey });
    },
    async buildImage(name, _steps, log) {
      // Built from the same Dockerfile the other providers take their RUN steps from, so the template holds the same tools.
      const template = Template().fromDockerfile(readFileSync(DOCKERFILE, "utf8"));
      await Template.build(template, name, { apiKey, onBuildLogs: (entry) => log(entry.message) });
    },
    async create(spec, tag) {
      const variant = spec.cpu && spec.image === null ? `-${spec.cpu}x${spec.memory_gib}` : "";
      const box = await Sandbox.create(imageName(spec, base) + variant, {
        apiKey,
        metadata: { [TAG]: tag },
        timeoutMs,
        lifecycle: { onTimeout: "pause" },
      });
      return box.sandboxId;
    },
    async list() {
      const pages = Sandbox.list({ apiKey });
      const all = [];
      while (pages.hasNext) all.push(...(await pages.nextItems()));
      return all.map((s) => ({ id: s.sandboxId, tags: s.metadata }));
    },
    async exec(id, command) {
      return (await (await connect(id)).commands.run(command)).stdout;
    },
    async openPty(id, size, onData) {
      const sandbox = await connect(id);
      const pty = await sandbox.pty.create({ cols: size.cols, rows: size.rows, onData, timeoutMs });
      return {
        write: (data) => sandbox.pty.sendInput(pty.pid, data),
        resize: (next) => sandbox.pty.resize(pty.pid, next),
        close: async () => {
          await pty.kill();
        },
        exited: pty.wait().then(() => undefined, () => undefined),
      };
    },
    async suspend(id) {
      await Sandbox.pause(id, { apiKey });
    },
    async resume(id) {
      await connect(id).catch((err) => {
        throw err instanceof NotFoundError ? new SandboxGoneError(`sandbox ${id} is gone`) : err;
      });
    },
    async destroy(id) {
      await Sandbox.kill(id, { apiKey });
    },
  };
}
