// InstaBox (P3.1 D5). Pause is called suspend and keeps memory and processes.
// The public API fixes the size (4 vCPU, 8 GiB) and refuses others, so the spec's size is not sent.
// Auto-suspend is left at InstaBox's default. The free plan cannot change it (403 spec_not_allowed when sent), and it
// pauses a sandbox after 30 idle minutes. A harness waiting on a model API can look idle to it; a paid plan can turn it
// off (autoSuspendMs: 0). Nothing here pauses idle sessions.
// The base snapshot is built from the recipe the first time a connection needs it (provision.ts), in a builder sandbox of its own.

import { InstaboxError, Sandbox } from "@insforge/instabox-sdk";
import { SandboxGoneError } from "../../ports.ts";
import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver } from "../adapter.ts";
import { PortAddress } from "../port.ts";
import { runSteps } from "../provision.ts";

/** P8.1 D5: every call takes the key the worker opened for it; nothing is read from the environment. */
export function instaboxDriver(cfg: Config, apiKey: string, base: string): Driver {
  const attach = (id: string, resume: boolean) => Sandbox.connect(id, { apiKey, resume });
  const buildMs = cfg.timeouts.imageBuildMinutes * 60_000;
  const hasImage = async (name: string) => (await Sandbox.listSnapshots({ apiKey })).some((s) => s.name === name);
  return {
    async create(spec, tag) {
      return (await Sandbox.create(imageName(spec, base), { apiKey, metadata: { [TAG]: tag } })).sandboxId;
    },
    hasImage,
    async buildImage(name, steps, log) {
      // archiveMs stops a builder whose worker died, so it is not left running for good.
      const box = await Sandbox.create(cfg.instabox.template, { apiKey, archiveMs: buildMs });
      try {
        await runSteps((command) => box.commands.run(command, { timeoutMs: cfg.timeouts.imageStepMinutes * 60_000 }), steps, log);
        await box.stop(); // a stopped sandbox has no process writing to its disk while it is saved
        if (await hasImage(name)) return;
        await box.createSnapshot({ name, description: "agentbase base image", rootOnly: true }); // the installs are on the root disk; /data is per sandbox
      } finally {
        await Sandbox.kill(box.sandboxId, { apiKey }); // saved, or the name was taken, or the build failed: the builder is not needed any more
      }
    },
    async list() {
      return (await Sandbox.list({ apiKey })).map((s) => ({ id: s.sandboxId, tags: s.metadata }));
    },
    async exec(id, command) {
      // Streaming the output avoids the 1 MiB cap on a buffered result, which a log read can exceed.
      let out = "";
      const box = await attach(id, false).catch((err) => {
        throw err instanceof InstaboxError && err.status === 404 ? new SandboxGoneError(`sandbox ${id} is gone`) : err;
      });
      await box.commands.run(command, { onStdout: (chunk) => void (out += chunk) });
      return out;
    },
    async sshCredentials(id, publicKey, ttlSeconds) {
      // The ssh category: InstaBox has no pty API, so the CLI connects with these credentials (src/sandbox/attach.ts).
      return (await attach(id, false).catch((err) => {
        throw err instanceof InstaboxError && err.status === 404 ? new SandboxGoneError(`sandbox ${id} is gone`) : err;
      })).sshCredentials(publicKey, { ttlSeconds });
    },
    async publishPort(id, port) {
      // Public, as InstaBox publishes it for any port: the port's own protocol (T3 Code's DPoP, for one) is what checks a caller.
      const published = await (await attach(id, false)).ports.publish(port, { access: "public" });
      return PortAddress.parse({ url: published.url, port });
    },
    async suspend(id) {
      await (await attach(id, false)).pause();
    },
    async resume(id) {
      await attach(id, true).catch((err) => {
        throw err instanceof InstaboxError && err.status === 404 ? new SandboxGoneError(`sandbox ${id} is gone`) : err;
      });
    },
    async destroy(id) {
      await Sandbox.kill(id, { apiKey });
    },
  };
}
