// E2B (P3.1 D3, D4). CPU and memory are fixed per template build, so a sized spec names a template variant of its image.
// Pausing keeps memory; every exec renews the timeout, so auto-pause fires only after the worker stops polling (B-9).

import { readFileSync } from "node:fs";
import { GuestUnresponsiveError, NotFoundError, Sandbox, Template } from "e2b";
import { SandboxGoneError } from "../../ports.ts";
import type { Config } from "../../config.ts";
import { imageName, sizedImage, TAG, type Driver } from "../adapter.ts";
import { PortAddress } from "../port.ts";

/** The base image's Dockerfile (image/Dockerfile). E2B builds its template from it under the name the recipe gives. */
const DOCKERFILE = new URL("../../../image/Dockerfile", import.meta.url);
/** E2B takes a template's memory in MiB; a size gives it in GiB. */
const MIB_PER_GIB = 1024;

/** P8.1 D5: every call takes the key the worker opened for it; nothing is read from the environment. */
export function e2bDriver(cfg: Config, apiKey: string, base: string): Driver {
  const timeoutMs = cfg.timeouts.safetyNetMinutes * 60_000;
  // A sandbox paused while its guest agent was not responding cannot come back with its memory (the SDK's GuestUnresponsiveError). The
  // only way back is a cold boot from its disk, so that is what happens then: the processes in memory are gone, the files are kept.
  const connect = (id: string) =>
    Sandbox.connect(id, { apiKey, timeoutMs }).catch((err) =>
      err instanceof GuestUnresponsiveError ? Sandbox.connect(id, { apiKey, timeoutMs, onResume: "reboot" }) : Promise.reject(err),
    );
  return {
    sizedImages: true,
    async hasImage(name) {
      return Template.exists(name, { apiKey });
    },
    async buildImage(name, _steps, log, size) {
      // Built from the same Dockerfile the other providers take their RUN steps from, so the template holds the same tools.
      // A sized template fixes the CPU and memory its sandboxes get; the base template takes the SDK's defaults.
      const template = Template().fromDockerfile(readFileSync(DOCKERFILE, "utf8"));
      await Template.build(template, name, {
        apiKey,
        onBuildLogs: (entry) => log(entry.message),
        ...(size && { cpuCount: size.cpu, memoryMB: size.memory_gib * MIB_PER_GIB }),
      });
    },
    async create(spec, tag) {
      const image = sizedImage(spec, base)?.name ?? imageName(spec, base);
      const box = await Sandbox.create(image, {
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
      // E2B lists running and paused sandboxes by default; a sandbox that auto-paused on timeout shows as paused here.
      return all.map((s) => ({ id: s.sandboxId, tags: s.metadata, state: s.state }));
    },
    async exec(id, command) {
      // The SDK's own deadlines default to 60 s, shorter than a provider call is allowed (src/sandbox/adapter.ts). `requestTimeoutMs` is the
      // one that bounds the start handshake (the SDK's "Request handshake timed out"); `timeoutMs` is the RPC's connect timeout. Both get the limit.
      const limit = cfg.timeouts.providerCallSeconds * 1000;
      return (await (await connect(id)).commands.run(command, { requestTimeoutMs: limit, timeoutMs: limit })).stdout;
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
    async publishPort(id, port) {
      // E2B serves each port at its own host; the host is public unless the sandbox was made private.
      return PortAddress.parse({ url: `https://${(await connect(id)).getHost(port)}`, port });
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
