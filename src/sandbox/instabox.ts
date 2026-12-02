// InstaBox (P3.1 D5). Pause is called suspend and keeps memory and processes.
// The public API fixes the size (4 vCPU, 8 GiB) and refuses others, so the spec's size is not sent.
// Auto-suspend is left at InstaBox's default. The free plan cannot change it (403 spec_not_allowed when sent), and it
// pauses a sandbox after 30 idle minutes. A harness waiting on a model API can look idle to it; a paid plan can turn it
// off (autoSuspendMs: 0). The worker's own sweep pauses idle sessions too.
// The base snapshot is built automatically the first time a sandbox is created from it (instabox-bake.ts).

import { InstaboxError, Sandbox } from "@insforge/instabox-sdk";
import { z } from "zod";
import { SandboxGoneError } from "../worker/ports.ts";
import { imageName, TAG, type Config, type Driver } from "./adapter.ts";
import { BAKE_TIMEOUT_MS, ensureBaseSnapshot, recipeSteps, type BakeBox, type BakeProvider } from "./instabox-bake.ts";

export const InstaboxConfig = z.object({
  /** The InstaBox template a base snapshot is built on. It must provide Node 22 and apt. */
  INSTABOX_BASE_TEMPLATE: z.string().min(1).default("universal"),
});
export type InstaboxConfig = z.infer<typeof InstaboxConfig>;

/** The sandbox metadata that marks a bake, so other workers can see it is in progress. */
const BAKE = { purpose: "agentbase-bake" };
/** A bake's command limit (the provider's maximum for one command). */
const STEP_TIMEOUT_MS = 600_000;

function instaboxBakeProvider(): BakeProvider {
  return {
    async hasSnapshot(name) {
      return (await Sandbox.listSnapshots()).some((s) => s.name === name);
    },
    async countBakes(tag, since) {
      return (await Sandbox.list({ metadata: { ...BAKE, tag } })).filter((s) => s.startedAt.getTime() >= since).length;
    },
    async start(template, tag) {
      // archiveMs stops a bake that its worker died in, so it is not left running for good.
      const box = await Sandbox.create(template, { metadata: { ...BAKE, tag }, archiveMs: BAKE_TIMEOUT_MS });
      const bakeBox: BakeBox = {
        id: box.sandboxId,
        run: async (command) => {
          await box.commands.run(command, { timeoutMs: STEP_TIMEOUT_MS });
        },
        stop: () => box.stop(),
        save: async (name, description) => {
          await box.createSnapshot({ name, description, rootOnly: true }); // the installs are on the root disk; /data is per sandbox
        },
      };
      return bakeBox;
    },
    async kill(id) {
      await Sandbox.kill(id);
    },
  };
}

export function instaboxDriver(cfg: Config, base: InstaboxConfig): Driver {
  const attach = (id: string, resume: boolean) => Sandbox.connect(id, { resume });
  const provider = instaboxBakeProvider();
  // One bake per worker process, however many sessions need the image at once. A failed bake is retried on the next create.
  let baseReady: Promise<void> | undefined;
  const ensureBase = () => {
    baseReady ??= recipeSteps()
      .then((steps) => ensureBaseSnapshot(provider, { tag: cfg.AGENTBASE_IMAGE_TAG, template: base.INSTABOX_BASE_TEMPLATE, steps }))
      .catch((err: unknown) => {
        baseReady = undefined;
        throw err;
      });
    return baseReady;
  };
  return {
    async create(spec, tag) {
      // A spec's own image is the caller's responsibility; only the service's base image is built here.
      if (!spec.image) await ensureBase();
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
