// E2B (P3.1 D3, D4). CPU and memory are fixed per template build, so a sized spec names a template variant of its image.
// Pausing keeps memory; every exec renews the timeout, so auto-pause fires only after the worker stops polling (B-9).

import { NotFoundError, Sandbox } from "e2b";
import { SandboxGoneError } from "../worker/ports.ts";
import { imageName, TAG, type Config, type Driver } from "./adapter.ts";

/** P8.1 D5: every call takes the key the worker opened for it; nothing is read from the environment. */
export function e2bDriver(cfg: Config, apiKey: string): Driver {
  const timeoutMs = cfg.AGENTBASE_SAFETY_NET_MINUTES * 60_000;
  const connect = (id: string) => Sandbox.connect(id, { apiKey, timeoutMs });
  return {
    async create(spec, tag) {
      const variant = spec.cpu && spec.image === null ? `-${spec.cpu}x${spec.memory_gib}` : "";
      const box = await Sandbox.create(imageName(spec, cfg.AGENTBASE_IMAGE_TAG) + variant, {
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
