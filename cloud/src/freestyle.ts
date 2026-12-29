// Freestyle (https://freestyle.sh), the Worker's driver (P7.1), over its SDK. A machine is a VM. Pause keeps its memory and start resumes
// it, so its processes survive a stop. The VM carries the machine's tag as metadata, so a listing matches it to its machine. The agentbase
// image is a snapshot built from the recipe on the first connection that needs it, in a builder VM that is deleted afterwards. Headless:
// no terminal, so a session runs by turns. The SDK loads on first use: its module does not load in the test pool.
import type { Freestyle, FirewallSpec, VmData } from "freestyle";
import { FreestyleSettings } from "../../src/sandbox/freestyle/settings.ts";
import { memoryBuildLock, parseRecipe } from "../../src/sandbox/image.ts";
import { MIB_PER_GIB, SANDBOX_SIZES } from "../../src/sandbox/sizes.ts";
import { backgroundCommand, buildAgentbaseImage, parsePid, statusOf, TIMING, within } from "./sdk-common";
import DOCKERFILE from "./image.generated.ts";
import type { CheckOutcome, ListedState, SandboxDriver } from "./e2b";

const settings = FreestyleSettings.parse({});
const sdk = () => import("freestyle");
type Vm = ReturnType<Freestyle["vms"]["ref"]>;

/** Freestyle refuses a VM without a firewall: this one reaches the public internet and nothing else. */
const FIREWALL: FirewallSpec = { rules: [{ action: "allow", source: {}, destination: { public: true } }] };
/** The state a listing reports for each VM state. A VM between states (starting, pausing) reports none: the next listing reads it again. */
const LISTED: Record<string, ListedState | undefined> = { running: "running", paused: "paused", stopped: "paused" };

const RECIPE = parseRecipe(DOCKERFILE);
const BUILDS = memoryBuildLock();

async function client(apiKey: string): Promise<Freestyle> {
  const { Freestyle } = await sdk();
  return new Freestyle({ apiKey });
}

/** One command run to completion, as `linuxUser` (the VM's default user when none is given). A null status means Freestyle's limit ended it. */
async function runIn(vm: Vm, command: string, timeoutMs: number, linuxUser?: string): Promise<string> {
  const { stdout, stderr, statusCode } = await within(timeoutMs, "the command", vm.exec({ command, timeoutMs, ...(linuxUser && { linuxUser }) }));
  if (statusCode == null) throw new Error(`the command ran past ${timeoutMs / 1000}s`);
  if (statusCode !== 0) throw new Error(`exit ${statusCode}: ${stderr ?? ""}`);
  return stdout ?? "";
}

/** Whether the snapshot `name` exists, read a page at a time. */
async function hasImage(freestyle: Freestyle, name: string): Promise<boolean> {
  for (let seen = 0; ; ) {
    const page = await freestyle.vms.snapshots.list({ offset: seen });
    if (page.snapshots.some((snapshot) => snapshot.slug === name)) return true;
    seen += page.snapshots.length;
    if (page.snapshots.length === 0 || seen >= page.totalCount) return false;
  }
}

/** Builds the snapshot `name`: the recipe's steps run as root in a builder VM, which is saved and then deleted, saved or not. */
async function buildImage(freestyle: Freestyle, name: string, steps: string[], log: (line: string) => void): Promise<void> {
  // ttlSeconds deletes a builder whose worker died, so it is not left running for good.
  const { vm, vmId } = await freestyle.vms.create({ firewall: FIREWALL, ttlSeconds: TIMING.build / 1000 });
  try {
    for (const step of steps) {
      log(`$ ${step}`);
      await runIn(vm, step, TIMING.step, settings.rootUser);
    }
    if (!(await hasImage(freestyle, name))) await vm.snapshot({ slug: name });
  } finally {
    await freestyle.vms.delete(vmId);
  }
}

/** The agentbase snapshot's name, built on the account first when it does not exist yet. */
async function agentbaseImage(apiKey: string): Promise<string> {
  const freestyle = await client(apiKey);
  return buildAgentbaseImage(
    RECIPE,
    { hasImage: (name) => hasImage(freestyle, name), buildImage: (name, steps, log) => buildImage(freestyle, name, steps, log) },
    BUILDS,
  );
}

/** The driver the Worker calls for a Freestyle machine. Each call takes the key the Worker opened from the vault. */
export const freestyle: SandboxDriver = {
  supervisor: "process",
  timeout: { min: 1, max: null },
  sizes: SANDBOX_SIZES.freestyle,
  async check(apiKey): Promise<CheckOutcome> {
    try {
      await within(TIMING.call, "the key check", (await client(apiKey)).vms.list({ limit: 1 }));
      return "ok";
    } catch (err) {
      const status = statusOf(err);
      return status === 401 || status === 403 ? "refused" : "unavailable";
    }
  },
  async create(apiKey, { image, size, metadata }) {
    const { vm, vmId } = await (await client(apiKey)).vms.create({
      snapshotId: image ?? (await agentbaseImage(apiKey)),
      metadata,
      firewall: FIREWALL,
    });
    // The snapshot's own size is the platform's default; a size is applied with a resize after create. A resize only grows, so a size
    // below the snapshot's is refused by Freestyle, as the host's driver does.
    if (size.cpu !== null && size.memory_gib !== null) await vm.resize({ cpu: size.cpu, memory: size.memory_gib * MIB_PER_GIB });
    return vmId;
  },
  async pause(apiKey, id) {
    await within(TIMING.call, `VM ${id} pause`, (await client(apiKey)).vms.ref(id).pause());
  },
  async resume(apiKey, id) {
    await within(TIMING.call, `VM ${id} start`, (await client(apiKey)).vms.ref(id).start());
  },
  async destroy(apiKey, id) {
    try {
      await (await client(apiKey)).vms.delete(id);
    } catch (err) {
      if (statusOf(err) !== 404) throw err; // already gone counts as destroyed
    }
  },
  async list(apiKey) {
    const freestyle = await client(apiKey);
    const all: VmData[] = [];
    for (;;) {
      const page = await within(TIMING.call, "the listing", freestyle.vms.list({ offset: all.length }));
      all.push(...page.vms);
      if (page.vms.length === 0 || all.length >= page.totalCount) break;
    }
    return all.flatMap((vm) => {
      const state = LISTED[vm.state];
      return state === undefined ? [] : [{ id: vm.id, state, metadata: vm.metadata ?? {} }];
    });
  },
  // Freestyle's own limit is 30 s unless one is sent, so every command carries the call deadline.
  run: async (apiKey, id, command) => runIn((await client(apiKey)).vms.ref(id), command, TIMING.call),
  async start(apiKey, id, command) {
    return parsePid(await runIn((await client(apiKey)).vms.ref(id), backgroundCommand(command), TIMING.call));
  },
  isGone: (err) => statusOf(err) === 404,
};
