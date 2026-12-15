// Daytona (P3.1 D3, D4). A sandbox starts from a snapshot; container sandboxes stop rather than pause, and files survive.
// CPU and memory can be set only when creating from an image, not from a snapshot (P1.1 B-14), so the snapshot's size applies.

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Daytona, DaytonaNotFoundError, Image } from "@daytonaio/sdk";
import { SandboxGoneError } from "../../ports.ts";
import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver } from "../adapter.ts";

/** The base image's Dockerfile (image/Dockerfile). Daytona builds its snapshot from it under the name the recipe gives. */
const DOCKERFILE = fileURLToPath(new URL("../../../image/Dockerfile", import.meta.url));

/** P8.1 D5: the client is built with the key the worker opened for it; nothing is read from the environment. */
export function daytonaDriver(cfg: Config, apiKey: string, base: string): Driver {
  const daytona = new Daytona({ apiKey });
  return {
    async hasImage(name) {
      try {
        await daytona.snapshot.get(name);
        return true;
      } catch (err) {
        if (err instanceof DaytonaNotFoundError) return false;
        throw err;
      }
    },
    async buildImage(name, _steps, log) {
      // Built from the same Dockerfile the other providers take their RUN steps from, so the snapshot holds the same tools.
      await daytona.snapshot.create({ name, image: Image.fromDockerfile(DOCKERFILE) }, { onLogs: log });
    },
    async create(spec, tag) {
      const box = await daytona.create({
        snapshot: imageName(spec, base),
        labels: { [TAG]: tag },
        autoStopInterval: cfg.timeouts.safetyNetMinutes,
      });
      return box.id;
    },
    async list() {
      const all = [];
      for await (const box of daytona.list()) all.push({ id: box.id, tags: box.labels });
      return all;
    },
    async exec(id, command) {
      const { exitCode, result } = await (await daytona.get(id)).process.executeCommand(command);
      if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${result}`);
      return result;
    },
    async openPty(id, size, onData) {
      const pty = await (await daytona.get(id)).process.createPty({ id: randomUUID(), cols: size.cols, rows: size.rows, onData });
      return {
        write: (data) => pty.sendInput(data),
        resize: async ({ cols, rows }) => {
          await pty.resize(cols, rows);
        },
        close: () => pty.kill(),
        exited: pty.wait().then(() => undefined, () => undefined),
      };
    },
    async suspend(id) {
      await daytona.stop(await daytona.get(id));
    },
    async resume(id) {
      try {
        const box = await daytona.get(id);
        if (box.state !== "started") await daytona.start(box);
      } catch (err) {
        throw err instanceof DaytonaNotFoundError ? new SandboxGoneError(`sandbox ${id} is gone`) : err;
      }
    },
    async destroy(id) {
      await daytona.delete(await daytona.get(id));
    },
  };
}
