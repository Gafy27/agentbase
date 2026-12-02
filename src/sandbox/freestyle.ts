// Freestyle (P3.1, P8.1). A VM is paused by suspend, which keeps its memory, and started again by resume. Each VM carries the
// machine tag as metadata, so the listing can match it to its machine row (P3.1 L1). The image is a snapshot slug, so the
// operator makes `agentbase-<tag>` with vm.snapshot({ slug }). Hardware is set when the snapshot is made; a spec's cpu and
// memory are applied with a resize after create, and a resize only grows, so a smaller size than the snapshot's is refused.

import { Freestyle, FreestyleApiError, type FirewallSpec, type VmData } from "freestyle";
import { SandboxGoneError } from "../worker/ports.ts";
import { imageName, TAG, type Config, type Driver } from "./adapter.ts";

/** Freestyle refuses a VM without a firewall: this one lets it reach the public internet and nothing else. */
const FIREWALL: FirewallSpec = { rules: [{ action: "allow", source: {}, destination: { public: true } }] };
const MIB_PER_GIB = 1024;

/** P8.1 D5: the client is built with the key the worker opened for it; nothing is read from the environment. */
export function freestyleDriver(cfg: Config, apiKey: string): Driver {
  const freestyle = new Freestyle({ apiKey });
  return {
    async create(spec, tag) {
      const { vm, vmId } = await freestyle.vms.create({
        snapshotId: imageName(spec, cfg.AGENTBASE_IMAGE_TAG),
        metadata: { [TAG]: tag },
        firewall: FIREWALL,
      });
      if (spec.cpu !== null && spec.memory_gib !== null) await vm.resize({ cpu: spec.cpu, memory: spec.memory_gib * MIB_PER_GIB });
      return vmId;
    },
    async list() {
      const all: VmData[] = [];
      let page;
      do {
        page = await freestyle.vms.list({ offset: all.length });
        all.push(...page.vms);
      } while (page.vms.length > 0 && all.length < page.totalCount);
      return all.map((vm) => ({ id: vm.id, tags: vm.metadata }));
    },
    async exec(id, command) {
      const { stdout, stderr, statusCode } = await freestyle.vms.ref(id).exec(command);
      if (statusCode !== 0) throw new Error(`exit ${statusCode}: ${stderr ?? ""}`);
      return stdout ?? "";
    },
    async suspend(id) {
      await freestyle.vms.ref(id).pause();
    },
    async resume(id) {
      await freestyle.vms.ref(id).start().catch((err) => {
        throw err instanceof FreestyleApiError && err.status === 404 ? new SandboxGoneError(`sandbox ${id} is gone`) : err;
      });
    },
    async destroy(id) {
      await freestyle.vms.delete(id);
    },
  };
}
