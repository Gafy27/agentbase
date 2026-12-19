// Vercel Sandbox (https://vercel.com/docs/sandbox). A sandbox is a Linux microVM of a Vercel project, named by Vercel, whose user has
// passwordless sudo. A machine is a persistent sandbox: stop saves its disk to a snapshot and drops its processes, and a resume starts a new
// session from that snapshot. Each session runs at most the configured minutes, then Vercel stops it as a stop would. The image is a snapshot
// of a builder sandbox named after the image, built from the recipe the first time a connection needs it (provision.ts); the builder keeps
// the snapshot's id in a tag once the snapshot is made, so an image is ready exactly when that tag is there.

import { APIError, Sandbox } from "@vercel/sandbox";
import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver, type ListedState } from "../adapter.ts";
import { PortAddress } from "../port.ts";
import { runSteps } from "../provision.ts";
import { waitFor } from "../wait.ts";
import { parseVercelKey } from "./key.ts";

type Status = "pending" | "running" | "stopping" | "stopped" | "failed" | "aborted" | "snapshotting";
/** The states a listing reports. A sandbox between states (pending, stopping, snapshotting) reports none: the next sync reads it again. */
const STATES: Partial<Record<Status, ListedState>> = { running: "running", stopped: "paused" };
/** Session states a sandbox does not run from without a resume. */
const ENDED = new Set<Status>(["failed", "aborted"]);
/** The builder's tag that holds the id of the image's snapshot, set once the snapshot is made. */
export const IMAGE_TAG = "agentbase_image";
/** Snapshot expiration that keeps a snapshot until it is deleted: an image, and a paused machine's disk, must outlive Vercel's 30 days. */
const KEEP = 0;

const isMissing = (err: unknown) => err instanceof APIError && (err.response.status === 404 || err.response.status === 410);

/** every call takes the key the server opened for it (a team, a project and a token); nothing is read from the environment. */
export function vercelDriver(cfg: Config, apiKey: string, base: string): Driver {
  const creds = parseVercelKey(apiKey);
  const v = cfg.vercel;
  const callMs = cfg.timeouts.providerCallSeconds * 1000;
  const get = (name: string) => Sandbox.get({ name, ...creds });
  const settled = (name: string, want: "running" | "stopped") =>
    waitFor(`Vercel sandbox ${name} to be ${want}`, async () => {
      const sandbox = await get(name);
      if (want === "running" && ENDED.has(sandbox.status)) throw new Error(`Vercel sandbox ${name} is ${sandbox.status}`);
      return sandbox.status === want ? sandbox : undefined;
    }, { timeoutMs: callMs, pollMs: cfg.timeouts.sandboxPollMs });
  /** One command run to completion. Vercel streams the whole output, so nothing is cut; a non-zero exit (a timeout's SIGKILL too) throws. */
  const run = async (sandbox: Sandbox, command: string, timeoutMs: number, sudo: boolean) => {
    const done = await sandbox.runCommand({ cmd: "sh", args: ["-c", command], sudo, timeoutMs });
    const [stdout, stderr] = await Promise.all([done.stdout(), done.stderr()]);
    if (done.exitCode !== 0) throw new Error(`exit ${done.exitCode}: ${stderr}`);
    return stdout;
  };
  /** A command in a machine. A stopped persistent sandbox starts a new session for it (the SDK's own resume). */
  const exec = async (name: string, command: string, sudo: boolean) => run(await get(name), command, callMs, sudo);
  /** The id of the image's snapshot, when its build finished. */
  const imageSnapshot = async (name: string) => {
    try {
      return (await get(name)).tags?.[IMAGE_TAG];
    } catch (err) {
      if (isMissing(err)) return undefined;
      throw err;
    }
  };
  return {
    dropsProcesses: true,
    async create(spec, tag) {
      const name = imageName(spec, base);
      const snapshotId = await imageSnapshot(name);
      if (!snapshotId) throw new Error(`the Vercel image ${name} has not been built`);
      // Vercel gives 2 GB of memory per vCPU, so a size is its vCPUs (sizes.ts). With no size the sandbox gets Vercel's default.
      const sandbox = await Sandbox.create({
        ...creds,
        source: { type: "snapshot", snapshotId },
        persistent: true,
        timeout: v.sessionMinutes * 60_000,
        tags: { [TAG]: tag },
        snapshotExpiration: KEEP,
        // Each stop saves the disk; only the newest save is the machine's, so the one before it is deleted.
        keepLastSnapshots: { count: 1, expiration: KEEP, deleteEvicted: true },
        ...(spec.cpu !== null && { resources: { vcpus: spec.cpu } }),
        ...(v.region && { region: v.region }),
      });
      await settled(sandbox.name, "running");
      return sandbox.name;
    },
    hasImage: async (name) => (await imageSnapshot(name)) !== undefined,
    async buildImage(name, steps, log) {
      if (await imageSnapshot(name)) return;
      // A builder left by a build that failed, or whose worker died, holds no image: it goes before its name is used again.
      await get(name).then((old) => old.delete({ deleteOrphanSnapshots: true }), (err) => (isMissing(err) ? undefined : Promise.reject(err)));
      const minutes = Math.min(cfg.timeouts.imageBuildMinutes, v.sessionMinutes);
      // Its session ends with the build's deadline, so a builder whose worker died does not keep running.
      const builder = await Sandbox.create({
        ...creds,
        name,
        image: v.image,
        architecture: v.architecture,
        persistent: true,
        timeout: minutes * 60_000,
        ...(v.region && { region: v.region }),
      });
      let built = false;
      try {
        await settled(name, "running");
        // The recipe's system steps need root: they run with sudo, as the sandbox user's own steps would through it.
        await runSteps((command) => run(builder, command, cfg.timeouts.imageStepMinutes * 60_000, true), steps, log);
        const snapshot = await builder.snapshot({ expiration: KEEP }); // stops the builder
        await builder.update({ tags: { [IMAGE_TAG]: snapshot.snapshotId } });
        built = true;
      } finally {
        if (!built) await builder.delete({ deleteOrphanSnapshots: true });
      }
    },
    async list() {
      const all: { id: string; tags: Record<string, string>; state?: ListedState }[] = [];
      for await (const page of (await Sandbox.list({ ...creds, limit: 100 })).pages()) {
        for (const s of page.sandboxes) {
          const state = STATES[s.status];
          all.push({ id: s.name, tags: s.tags ?? {}, ...(state && { state }) });
        }
      }
      return all;
    },
    isGone: isMissing,
    exec: (id, command) => exec(id, command, false),
    execAsRoot: (id, command) => exec(id, command, true),
    // The SDK's file API: the text goes in the request body, not in a command (a login, src/agents/login.ts placeLoginFile).
    writeFile: async (id, path, text) => (await get(id)).writeFiles([{ path, content: Buffer.from(text, "utf8") }]),
    async publishPort(id, port) {
      // Public, as the other providers publish a port: the port's own protocol (T3 Code's DPoP, for one) is what checks a caller. Vercel
      // routes only the ports a sandbox declares, and an update takes the whole list, so a new port is added to the ones it has.
      let sandbox = await get(id);
      if (!sandbox.routes.some((r) => r.port === port)) {
        await sandbox.update({ ports: [...sandbox.routes.map((r) => r.port), port] });
        sandbox = await get(id);
      }
      return PortAddress.parse({ url: sandbox.domain(port), port });
    },
    async suspend(id) {
      const sandbox = await get(id);
      if (sandbox.status === "stopped") return;
      await sandbox.stop();
      await settled(id, "stopped");
    },
    async resume(id) {
      const sandbox = await Sandbox.get({ name: id, resume: true, ...creds });
      if (sandbox.status !== "running") await settled(id, "running");
    },
    async destroy(id) {
      await (await get(id)).delete({ deleteOrphanSnapshots: true });
    },
  };
}
