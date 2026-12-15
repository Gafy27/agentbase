// boxd (https://docs.boxd.sh). A machine is a microVM. Pause suspends it to RAM and keeps its processes; resume thaws it. A machine boxd
// suspended or hibernated on its own (its idle timers) is brought back the same way. The image is a boxd snapshot, built from the recipe the
// first time a connection needs it (provision.ts), in a builder machine of its own. A snapshot keeps the builder's size, so a spec's size is
// applied with a resize after the machine is created: a fresh machine has nothing in memory to lose to the reboot a resize takes.

import { Boxd, NotFoundError, type MachineStatus } from "@boxd-sh/sdk";
import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver, type ListedState } from "../adapter.ts";
import { PortAddress } from "../port.ts";
import { runSteps } from "../provision.ts";
import { waitFor } from "../wait.ts";

/** The states a listing reports. A machine between states (pending, starting, migrating) reports none: the next sync reads it again. */
const STATES: Partial<Record<MachineStatus, ListedState>> = { running: "running", suspended: "paused", hibernated: "paused", stopped: "paused" };

/**
 * One client per key, endpoint and region. A client holds a gRPC connection, and a driver is built for every call (P8.1 D5), so a client made
 * per driver would open a connection per call. Its per-request deadline is the longest call a driver makes, a build step; every other call
 * is held to the provider-call deadline by shellAdapter.
 */
const clients = new Map<string, Boxd>();
const clientFor = (cfg: Config, apiKey: string) => {
  const key = JSON.stringify([apiKey, cfg.boxd.api, cfg.boxd.region, cfg.timeouts.imageStepMinutes]);
  let client = clients.get(key);
  if (!client) {
    client = new Boxd({ apiKey, baseURL: cfg.boxd.api, timeout: cfg.timeouts.imageStepMinutes * 60_000, ...(cfg.boxd.region && { region: cfg.boxd.region }) });
    clients.set(key, client);
  }
  return client;
};

/** P8.1 D5: every call takes the key the worker opened for it; nothing is read from the environment. */
export function boxdDriver(cfg: Config, apiKey: string, base: string): Driver {
  const boxd = clientFor(cfg, apiKey);
  const callMs = cfg.timeouts.providerCallSeconds * 1000;
  const safetyNetSeconds = cfg.timeouts.safetyNetMinutes * 60;
  const ready = (id: string) => boxd.machines.waitUntilReady(id, { timeout: callMs });
  const run = async (id: string, command: string, timeout: number) => {
    const { stdout, stderr, exitCode } = await boxd.machines.exec(id, { command, timeout });
    if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${stderr}`);
    return stdout;
  };
  const hasImage = async (name: string) => {
    try {
      return (await boxd.snapshots.get(name)).version !== null;
    } catch (err) {
      if (err instanceof NotFoundError) return false;
      throw err;
    }
  };
  return {
    async create(spec, tag) {
      const machine = await boxd.machines.create({
        fromSnapshot: imageName(spec, base),
        labels: { [TAG]: tag },
        // Suspended after the safety net's idle time, as the other providers pause or stop theirs; processes and memory are kept.
        config: { autoSuspendTimeout: safetyNetSeconds },
      });
      await ready(machine.id);
      if (spec.cpu !== null && spec.cpu !== machine.resources.vcpu) {
        await boxd.machines.resize(machine.id, { vcpu: spec.cpu });
        await ready(machine.id);
      }
      return machine.id;
    },
    hasImage,
    async buildImage(name, steps, log) {
      // autoDestroyTimeout deletes a builder whose worker died, so it is not left running for good.
      const builder = await boxd.machines.create({
        ...(cfg.boxd.image && { image: cfg.boxd.image }),
        config: { autoDestroyTimeout: cfg.timeouts.imageBuildMinutes * 60, autoSuspendTimeout: 0 },
      });
      try {
        await boxd.machines.waitUntilReady(builder.id, { timeout: callMs });
        await runSteps((command) => run(builder.id, command, cfg.timeouts.imageStepMinutes * 60_000), steps, log);
        if (await hasImage(name)) return;
        // The machine must be running while it is saved. A snapshot holds its disk and memory; a machine made from it boots from that.
        await boxd.snapshots.create(builder.id, name);
        await waitFor(`the boxd snapshot ${name}`, async () => {
          const snapshot = await boxd.snapshots.get(name);
          if (snapshot.status === "failed") throw new Error(`the boxd snapshot ${name} failed`);
          return snapshot.status === "ready" && snapshot.version !== null ? true : undefined;
        }, { timeoutMs: cfg.timeouts.imageBuildMinutes * 60_000, pollMs: cfg.timeouts.imagePollSeconds * 1000 });
      } finally {
        await boxd.machines.delete(builder.id); // saved, or the name was taken, or the build failed: the builder is not needed any more
      }
    },
    async list() {
      // Only machines with the machine tag: boxd filters on a label's presence.
      return (await boxd.machines.list({ labels: [TAG] })).map((m) => {
        const state = STATES[m.status];
        return { id: m.id, tags: m.labels, ...(state && { state }) };
      });
    },
    isGone: (err) => err instanceof NotFoundError,
    exec: (id, command) => run(id, command, callMs),
    async openPty(id, size, onData) {
      const stream = boxd.machines.streamExec(id, { command: "bash -l", tty: true, cols: size.cols, rows: size.rows });
      const exited = stream.wait().then(() => undefined, () => undefined);
      void (async () => {
        for await (const chunk of stream) onData(chunk);
      })().catch(() => undefined); // the stream ends with the process; exited reports it
      return {
        write: async (data) => stream.write(data),
        resize: async ({ cols, rows }) => stream.resize(cols, rows),
        close: async () => stream.close(),
        exited,
      };
    },
    async publishPort(id, port) {
      // Public, as the other providers publish a port: the port's own protocol (T3 Code's DPoP, for one) is what checks a caller.
      const name = `port-${port}`;
      // A route made before is refused as taken, and a cluster without sign-in makes the route and then refuses the setting: either way the
      // listing decides. The route missing from it means the create failed, so its error is the one thrown.
      const failure = await boxd.machines.proxies.create(id, name, port, { auth: "off" }).then(() => undefined, (err: unknown) => {
        if (err instanceof NotFoundError) throw err;
        return err;
      });
      const route = (await boxd.machines.proxies.list(id)).find((p) => p.name === name && p.port === port);
      if (!route) throw failure ?? new Error(`boxd made no route for port ${port} of machine ${id}`);
      if (route.auth) throw new Error(`boxd's route for port ${port} of machine ${id} asks for a boxd sign-in; turn it off for the org or the route`);
      return PortAddress.parse({ url: `https://${route.domain}`, port });
    },
    async suspend(id) {
      await boxd.machines.pause(id);
    },
    async resume(id) {
      const { status } = await boxd.machines.get(id);
      if (status === "suspended") await boxd.machines.resume(id);
      else if (status === "hibernated") await boxd.machines.wake(id);
      else if (status === "stopped") await boxd.machines.start(id);
      else if (status === "destroyed") throw new NotFoundError(`boxd machine ${id} is destroyed`);
      await ready(id);
    },
    async destroy(id) {
      await boxd.machines.delete(id);
    },
  };
}
