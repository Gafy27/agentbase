// InstaBox (P3.1 D5). Pause is called suspend and keeps memory and processes.
// The public API fixes the size (4 vCPU, 8 GiB) and refuses others, so the spec's size is not sent.
// Auto-suspend is left at InstaBox's default. The free plan cannot change it (403 spec_not_allowed when sent), and it
// pauses a sandbox after 30 idle minutes. A harness waiting on a model API can look idle to it; a paid plan can turn it
// off (autoSuspendMs: 0). The worker's own sweep pauses idle sessions too.
// The base snapshot is imported by the operator (P6.1 D4), never built here. If it is missing, create fails and names it.

import { InstaboxError, Sandbox } from "@insforge/instabox-sdk";
import { SandboxGoneError } from "../worker/ports.ts";
import { imageName, TAG, type Config, type Driver } from "./adapter.ts";

/** P8.1 D5: every call takes the key the worker opened for it; nothing is read from the environment. */
export function instaboxDriver(cfg: Config, apiKey: string): Driver {
  const attach = (id: string, resume: boolean) => Sandbox.connect(id, { apiKey, resume });
  return {
    async create(spec, tag) {
      const name = imageName(spec, cfg.AGENTBASE_IMAGE_TAG);
      try {
        const box = await Sandbox.create(name, { apiKey, metadata: { [TAG]: tag } });
        return box.sandboxId;
      } catch (err) {
        throw new Error(`instabox could not create a sandbox from ${name}; import that snapshot first (P6.1 D4): ${String(err)}`, { cause: err });
      }
    },
    async list() {
      return (await Sandbox.list({ apiKey })).map((s) => ({ id: s.sandboxId, tags: s.metadata }));
    },
    async exec(id, command) {
      // Streaming the output avoids the 1 MiB cap on a buffered result, which a log read can exceed.
      let out = "";
      await (await attach(id, false)).commands.run(command, { onStdout: (chunk) => void (out += chunk) });
      return out;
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
