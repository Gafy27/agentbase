// InstaBox (P3.1 D5). Pause is called suspend and keeps memory and processes.
// The public API fixes the size (4 vCPU, 8 GiB) and refuses others, so the spec's size is not sent.
// Auto-suspend is left at InstaBox's default. The free plan cannot change it (403 spec_not_allowed when sent), and it
// pauses a sandbox after 30 idle minutes. A harness waiting on a model API can look idle to it; a paid plan can turn it
// off (autoSuspendMs: 0). The worker's own sweep pauses idle sessions too.

import { InstaboxError, Sandbox } from "@insforge/instabox-sdk";
import { SandboxGoneError } from "../worker/ports.ts";
import { imageName, TAG, type Config, type Driver } from "./adapter.ts";

export function instaboxDriver(cfg: Config): Driver {
  const attach = (id: string, resume: boolean) => Sandbox.connect(id, { resume });
  return {
    async create(spec, tag) {
      const box = await Sandbox.create(imageName(spec, cfg.AGENTBASE_IMAGE_TAG), { metadata: { [TAG]: tag } });
      return box.sandboxId;
    },
    async list() {
      return (await Sandbox.list()).map((s) => ({ id: s.sandboxId, tags: s.metadata }));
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
      await Sandbox.kill(id);
    },
  };
}
