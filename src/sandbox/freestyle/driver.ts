// Freestyle (P3.1, P8.1). A VM is paused by suspend, which keeps its memory, and started again by resume. Each VM carries the
// machine tag as metadata, so the listing can match it to its machine row (P3.1 L1). The image is a snapshot slug, built from the
// recipe the first time a connection needs it (provision.ts). Hardware is set when the snapshot is made, and the builder has the
// platform's default size; a spec's cpu and memory are applied with a resize after create, and a resize only grows, so a smaller
// size than the snapshot's is refused.

import { Freestyle, FreestyleApiError, type ExecOptions, type FirewallSpec, type VmData, type VmState } from "freestyle";
import type { Config } from "../../config.ts";
import { imageName, MIB_PER_GIB, TAG, type Driver, type ListedState } from "../adapter.ts";
import { runSteps } from "../provision.ts";

/** Freestyle refuses a VM without a firewall: this one lets it reach the public internet and nothing else. */
const FIREWALL: FirewallSpec = { rules: [{ action: "allow", source: {}, destination: { public: true } }] };
/** The states a listing reports. A VM between states (starting, pausing) reports none: the next sync reads it again. */
const STATES: Partial<Record<VmState, ListedState>> = { running: "running", paused: "paused", stopped: "paused" };

/** P8.1 D5: the client is built with the key the worker opened for it; nothing is read from the environment. */
export function freestyleDriver(cfg: Config, apiKey: string, base: string): Driver {
  const freestyle = new Freestyle({ apiKey });
  /** One command run to completion. Freestyle's own limit is 30 s unless one is sent; a status of null means that limit ended it. */
  const run = async (ref: { exec(options: ExecOptions): Promise<{ stdout?: string | null; stderr?: string | null; statusCode?: number | null }> }, options: ExecOptions) => {
    const { stdout, stderr, statusCode } = await ref.exec(options);
    if (statusCode == null) throw new Error(`the command ran past ${options.timeoutMs! / 1000}s`);
    if (statusCode !== 0) throw new Error(`exit ${statusCode}: ${stderr ?? ""}`);
    return stdout ?? "";
  };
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
        // The recipe installs system packages, so its steps run as the root user; a turn runs as the VM's default user.
        const options = { linuxUser: cfg.freestyle.rootUser, timeoutMs: cfg.timeouts.imageStepMinutes * 60_000 };
        await runSteps((command) => run(vm, { command, ...options }), steps, log);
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
      return all.map((vm) => {
        const state = STATES[vm.state];
        return { id: vm.id, tags: vm.metadata, ...(state && { state }) };
      });
    },
    isGone: (err) => err instanceof FreestyleApiError && err.status === 404,
    exec: (id, command) => run(freestyle.vms.ref(id), { command, timeoutMs: cfg.timeouts.providerCallSeconds * 1000 }),
    // Freestyle names the user a command runs as, so system steps need no sudo in the VM.
    execAsRoot: (id, command) => run(freestyle.vms.ref(id), { command, linuxUser: cfg.freestyle.rootUser, timeoutMs: cfg.timeouts.providerCallSeconds * 1000 }),
    async suspend(id) {
      await freestyle.vms.ref(id).pause();
    },
    async resume(id) {
      await freestyle.vms.ref(id).start();
    },
    async destroy(id) {
      await freestyle.vms.delete(id);
    },
  };
}
