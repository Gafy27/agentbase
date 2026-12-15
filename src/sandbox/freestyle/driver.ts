// Freestyle (P3.1, P8.1). A VM is paused by suspend, which keeps its memory, and started again by resume. Each VM carries the
// machine tag as metadata, so the listing can match it to its machine row (P3.1 L1). The image is a snapshot slug, built from the
// recipe the first time a connection needs it (provision.ts). Hardware is set when the snapshot is made, and the builder has the
// platform's default size; a spec's cpu and memory are applied with a resize after create, and a resize only grows, so a smaller
// size than the snapshot's is refused.

import { Freestyle, FreestyleApiError, type FirewallSpec, type VmData } from "freestyle";
import { SandboxGoneError } from "../../ports.ts";
import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver } from "../adapter.ts";
import { runSteps } from "../provision.ts";

/** Freestyle refuses a VM without a firewall: this one lets it reach the public internet and nothing else. */
const FIREWALL: FirewallSpec = { rules: [{ action: "allow", source: {}, destination: { public: true } }] };
const MIB_PER_GIB = 1024;
/** The recipe installs system packages, so its steps run as root; a turn runs as the VM's default user. */
const BUILD_USER = "root";

/** P8.1 D5: the client is built with the key the worker opened for it; nothing is read from the environment. */
export function freestyleDriver(cfg: Config, apiKey: string, base: string): Driver {
  const freestyle = new Freestyle({ apiKey });
  const hasImage = async (name: string) => {
    for (let seen = 0, page; ; seen += page.snapshots.length) {
      page = await freestyle.vms.snapshots.list({ offset: seen });
      if (page.snapshots.some((s) => s.slug === name)) return true;
      if (page.snapshots.length === 0 || seen + page.snapshots.length >= page.totalCount) return false;
    }
  };
  return {
    async create(spec, tag) {
      const { vm, vmId } = await freestyle.vms.create({
        snapshotId: imageName(spec, base),
        metadata: { [TAG]: tag },
        firewall: FIREWALL,
      });
      if (spec.cpu !== null && spec.memory_gib !== null) await vm.resize({ cpu: spec.cpu, memory: spec.memory_gib * MIB_PER_GIB });
      return vmId;
    },
    hasImage,
    async buildImage(name, steps, log) {
      // ttlSeconds deletes a builder whose worker died, so it is not left running for good.
      const { vm, vmId } = await freestyle.vms.create({ firewall: FIREWALL, ttlSeconds: cfg.timeouts.imageBuildMinutes * 60 });
      try {
        await runSteps(async (command) => {
          const { stderr, statusCode } = await vm.exec({ command, linuxUser: BUILD_USER, timeoutMs: cfg.timeouts.imageStepMinutes * 60_000 });
          if (statusCode !== 0) throw new Error(`exit ${statusCode}: ${stderr ?? ""}`);
        }, steps, log);
        if (await hasImage(name)) return;
        await vm.snapshot({ slug: name });
      } finally {
        await freestyle.vms.delete(vmId); // saved, or the name was taken, or the build failed: the builder is not needed any more
      }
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
