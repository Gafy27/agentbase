// Daytona. A sandbox starts from a snapshot; container sandboxes stop rather than pause, and files survive.
// CPU and memory can be set only when creating from an image, not from a snapshot, so the snapshot's size applies.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daytona, DaytonaNotFoundError, Image, type SandboxState } from "@daytonaio/sdk";
import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver, type ListedState } from "../adapter.ts";
import { PortAddress } from "../port.ts";
import { dockerfileText } from "../provision.ts";

/** The states a listing reports. A sandbox between states (starting, stopping, archiving, ...) reports none: the next sync reads it again. */
const STATES: Partial<Record<SandboxState, ListedState>> = { started: "running", stopped: "paused", paused: "paused", archived: "paused" };

/** the client is built with the key the server opened for it; nothing is read from the environment. */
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
      // The SDK reads a file, so the Dockerfile with the configured ARG values is written to a directory of its own and removed after.
      const dir = mkdtempSync(join(tmpdir(), "agentbase-image-"));
      try {
        const file = join(dir, "Dockerfile");
        writeFileSync(file, dockerfileText(cfg.image.args));
        await daytona.snapshot.create({ name, image: Image.fromDockerfile(file) }, { onLogs: log });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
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
      for await (const box of daytona.list()) {
        const state = box.state && STATES[box.state];
        all.push({ id: box.id, tags: box.labels, ...(state && { state }) });
      }
      return all;
    },
    isGone: (err) => err instanceof DaytonaNotFoundError,
    async exec(id, command) {
      // Daytona's own default waits without end; the command gets the same deadline as every provider call, and is ended when it passes.
      const box = await daytona.get(id);
      const { exitCode, result } = await box.process.executeCommand(command, undefined, undefined, cfg.timeouts.providerCallSeconds);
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
    async publishPort(id, port) {
      // Public, as the other providers publish a port: the port's own protocol (T3 Code's DPoP, for one) is what checks a caller.
      // Daytona's preview links are private by default and need a token, so the sandbox's previews are made public first.
      const box = await daytona.get(id);
      if (!box.public) await box.setPublic(true);
      const preview = await box.getPreviewLink(port);
      return PortAddress.parse({ url: preview.url, port });
    },
    async suspend(id) {
      await daytona.stop(await daytona.get(id));
    },
    async resume(id) {
      const box = await daytona.get(id);
      if (box.state !== "started") await daytona.start(box);
    },
    async destroy(id) {
      await daytona.delete(await daytona.get(id));
    },
  };
}
