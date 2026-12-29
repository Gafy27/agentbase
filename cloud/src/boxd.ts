// boxd (https://boxd.sh), the Worker's driver (P7.1), over the SDK's fetch transport (`@boxd-sh/sdk/web`, not its gRPC one). A machine is a
// microVM. Pause suspends it to RAM and keeps its processes; resume thaws it. A machine boxd suspended or hibernated on its own is brought
// back the same way. The agentbase image is a snapshot built from the recipe on the first connection that needs it, in a builder machine
// deleted afterwards. The Worker has no size per machine yet, so a machine gets the snapshot's size. Headless: no terminal.
import type { Boxd, MachineStatus } from "@boxd-sh/sdk/web";
import { BoxdSettings } from "../../src/sandbox/boxd/settings.ts";
import { memoryBuildLock, parseRecipe } from "../../src/sandbox/image.ts";
import { SANDBOX_SIZES } from "../../src/sandbox/sizes.ts";
import { waitFor } from "../../src/sandbox/wait.ts";
import { backgroundCommand, buildAgentbaseImage, MACHINE_TAG, parsePid, statusOf, TIMING, within } from "./sdk-common";
import DOCKERFILE from "./image.generated.ts";
import type { CheckOutcome, ListedState, SandboxDriver } from "./e2b";

const settings = BoxdSettings.parse({});
const sdk = () => import("@boxd-sh/sdk/web");

/** The state a listing reports for each machine status. A machine between states (pending, starting, migrating) reports none. */
const LISTED: Partial<Record<MachineStatus, ListedState>> = { running: "running", suspended: "paused", hibernated: "paused", stopped: "paused" };

const RECIPE = parseRecipe(DOCKERFILE);
const BUILDS = memoryBuildLock();

async function client(apiKey: string): Promise<Boxd> {
  const { Boxd } = await sdk();
  return new Boxd({ apiKey, baseURL: settings.api, timeout: TIMING.step, ...(settings.region && { region: settings.region }) });
}

const ready = (boxd: Boxd, id: string) => boxd.machines.waitUntilReady(id, { timeout: TIMING.call });

/** One command run to completion. boxd's timeout is in ms. A non-zero exit is an error. */
async function run(boxd: Boxd, id: string, command: string, timeoutMs: number): Promise<string> {
  const { stdout, stderr, exitCode } = await boxd.machines.exec(id, { command, timeout: timeoutMs });
  if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${stderr}`);
  return stdout;
}

/** Whether the snapshot `name` is ready. A snapshot that does not exist is not. */
async function hasImage(boxd: Boxd, name: string): Promise<boolean> {
  const { NotFoundError } = await sdk();
  try {
    return (await boxd.snapshots.get(name)).version !== null;
  } catch (err) {
    if (err instanceof NotFoundError) return false;
    throw err;
  }
}

/** Builds the snapshot `name`: the recipe's steps run in a builder machine, which is saved and then deleted, saved or not. */
async function buildImage(boxd: Boxd, name: string, steps: string[], log: (line: string) => void): Promise<void> {
  // autoDestroyTimeout deletes a builder whose worker died, so it is not left running for good.
  const builder = await boxd.machines.create({
    ...(settings.image && { image: settings.image }),
    config: { autoDestroyTimeout: TIMING.build / 1000, autoSuspendTimeout: 0 },
  });
  try {
    await ready(boxd, builder.id);
    for (const step of steps) {
      log(`$ ${step}`);
      await run(boxd, builder.id, step, TIMING.step);
    }
    if (await hasImage(boxd, name)) return;
    await boxd.snapshots.create(builder.id, name);
    await waitFor(`the boxd snapshot ${name}`, async () => {
      const snapshot = await boxd.snapshots.get(name);
      if (snapshot.status === "failed") throw new Error(`the boxd snapshot ${name} failed`);
      return snapshot.status === "ready" && snapshot.version !== null ? true : undefined;
    }, { timeoutMs: TIMING.build, pollMs: TIMING.buildPoll });
  } finally {
    await boxd.machines.delete(builder.id);
  }
}

/** The agentbase snapshot's name, built on the account first when it does not exist yet. */
async function agentbaseImage(apiKey: string): Promise<string> {
  const boxd = await client(apiKey);
  return buildAgentbaseImage(
    RECIPE,
    { hasImage: (name) => hasImage(boxd, name), buildImage: (name, steps, log) => buildImage(boxd, name, steps, log) },
    BUILDS,
  );
}

/** The driver the Worker calls for a boxd machine. Each call takes the key the Worker opened from the vault. */
export const boxd: SandboxDriver = {
  supervisor: "process",
  timeout: { min: 1, max: null },
  sizes: SANDBOX_SIZES.boxd,
  async check(apiKey): Promise<CheckOutcome> {
    try {
      await within(TIMING.call, "the key check", (await client(apiKey)).machines.list());
      return "ok";
    } catch (err) {
      const status = statusOf(err);
      return status === 401 || status === 403 ? "refused" : "unavailable";
    }
  },
  async create(apiKey, { image, size, metadata }) {
    const boxd = await client(apiKey);
    const machine = await boxd.machines.create({
      fromSnapshot: image ?? (await agentbaseImage(apiKey)),
      labels: metadata,
      // Suspended after the safety net's idle time, as the other providers pause or stop theirs; processes and memory are kept.
      config: { autoSuspendTimeout: TIMING.safetyNetMinutes * 60 },
    });
    await ready(boxd, machine.id);
    // The vCPU count is changed with a resize after create, as the host's driver does; a fresh machine has nothing in memory to lose.
    if (size.cpu !== null && size.cpu !== machine.resources.vcpu) {
      await boxd.machines.resize(machine.id, { vcpu: size.cpu });
      await ready(boxd, machine.id);
    }
    return machine.id;
  },
  async pause(apiKey, id) {
    await within(TIMING.call, `machine ${id} pause`, (await client(apiKey)).machines.pause(id));
  },
  async resume(apiKey, id) {
    const boxd = await client(apiKey);
    const { status } = await within(TIMING.call, `machine ${id}`, boxd.machines.get(id));
    if (status === "suspended") await boxd.machines.resume(id);
    else if (status === "hibernated") await boxd.machines.wake(id);
    else if (status === "stopped") await boxd.machines.start(id);
    else if (status === "destroyed") {
      const { NotFoundError } = await sdk();
      throw new NotFoundError(`boxd machine ${id} is destroyed`);
    }
    await ready(boxd, id);
  },
  async destroy(apiKey, id) {
    try {
      await (await client(apiKey)).machines.delete(id);
    } catch (err) {
      if (!(err instanceof Error && err.name === "NotFoundError")) throw err; // already gone counts as destroyed
    }
  },
  async list(apiKey) {
    // Only machines with the machine tag: boxd filters on a label's presence, so another machine of the account is not listed.
    const machines = await within(TIMING.call, "the listing", (await client(apiKey)).machines.list({ labels: [MACHINE_TAG] }));
    return machines.flatMap((machine) => {
      const state = LISTED[machine.status];
      return state === undefined ? [] : [{ id: machine.id, state, metadata: machine.labels ?? {} }];
    });
  },
  run: async (apiKey, id, command) => run(await client(apiKey), id, command, TIMING.call),
  async start(apiKey, id, command) {
    return parsePid(await run(await client(apiKey), id, backgroundCommand(command), TIMING.call));
  },
  async publishPort(apiKey, id, port) {
    // Public, as the other providers publish a port: the port's own protocol is what checks a caller.
    const boxd = await client(apiKey);
    const name = `port-${port}`;
    // A route made before is refused as taken, and a cluster without sign-in makes the route and then refuses the setting: either way the
    // listing decides. A route missing from it means the create failed, so its error is the one thrown.
    const failure = await boxd.machines.proxies.create(id, name, port, { auth: "off" }).then(
      () => undefined,
      (err: unknown) => err,
    );
    const route = (await boxd.machines.proxies.list(id)).find((p) => p.name === name && p.port === port);
    if (!route) throw failure ?? new Error(`boxd made no route for port ${port} of machine ${id}`);
    if (route.auth) throw new Error(`boxd's route for port ${port} of machine ${id} asks for a boxd sign-in; turn it off for the org or the route`);
    return `https://${route.domain}`;
  },
  isGone: (err) => err instanceof Error && err.name === "NotFoundError",
};
