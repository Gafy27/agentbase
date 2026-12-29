// Vercel Sandbox (https://vercel.com/docs/sandbox), the Worker's driver (P7.1). A machine is a persistent sandbox of the key's project. A stop
// saves its disk to a snapshot and drops its processes; a resume starts a new session from that snapshot. Each session runs at most the
// configured minutes, then Vercel stops it as a stop would. The agentbase image is a snapshot of a builder sandbox named after the image,
// built on the first connection that needs it; the builder keeps the snapshot's id in a tag once it is made, so the image is ready exactly
// when that tag is there. The key is a team, a project and a token, sent as one JSON string (src/sandbox/vercel/key.ts). Headless: no terminal.
import type { Sandbox as VercelSandbox } from "@vercel/sandbox";
import { parseVercelKey, type VercelKey } from "../../src/sandbox/vercel/key.ts";
import { VercelSettings } from "../../src/sandbox/vercel/settings.ts";
import { ensureImage, memoryBuildLock, parseRecipe } from "../../src/sandbox/image.ts";
import { SANDBOX_SIZES } from "../../src/sandbox/sizes.ts";
import { waitFor } from "../../src/sandbox/wait.ts";
import { backgroundCommand, parsePid, statusOf, within } from "./sdk-common";
import DOCKERFILE from "./image.generated.ts";
import type { CheckOutcome, ListedState, SandboxDriver } from "./e2b";

/** Vercel's settings, with their defaults: the Worker reads none from its environment yet. */
const settings = VercelSettings.parse({});

/** The SDK loads on first use: its node imports do not load in the test pool, so a top-level import would break every test (as E2B's does). */
const sdk = () => import("@vercel/sandbox");

/** The deadlines and waits, in ms or minutes. The SDK sets none of its own, and a call left waiting holds the request. */
const TIMING = {
  call: 120_000,
  poll: 1_000,
  step: 10 * 60_000,
  buildMinutes: 30,
  build: 30 * 60_000,
  buildPoll: 15_000,
} as const;

/**
 * The state a listing reports for each status. A transitional status reports the state it is heading to, so a machine whose sandbox is
 * between states is not read as gone. A failed or aborted sandbox does not come back: a listing leaves it out.
 */
const LISTED: Record<string, ListedState | undefined> = {
  pending: "running", running: "running",
  stopping: "paused", snapshotting: "paused", stopped: "paused",
};
/** The builder's tag that holds the id of the image's snapshot, set once the snapshot is made. */
const IMAGE_TAG = "agentbase_image";
/** Snapshots kept until they are deleted: an image, and a paused machine's disk, must outlive Vercel's default expiry. */
const KEEP = 0;

/** Vercel's answer for a sandbox, or a snapshot, that does not exist. */
const isMissing = (err: unknown): boolean => [404, 410].includes(statusOf(err) ?? 0);

/** One command, run to completion. Vercel streams the whole output, so nothing is cut; a non-zero exit (a timeout's kill too) throws. */
async function runIn(sandbox: VercelSandbox, command: string, sudo: boolean): Promise<string> {
  const done = await sandbox.runCommand({ cmd: "sh", args: ["-c", command], sudo, timeoutMs: TIMING.call });
  const [stdout, stderr] = await Promise.all([done.stdout(), done.stderr()]);
  if (done.exitCode !== 0) throw new Error(`exit ${done.exitCode}: ${stderr}`);
  return stdout;
}

/** The sandbox of this name, as the SDK reads it (a stopped one is not resumed). */
async function get(apiKey: string, name: string): Promise<VercelSandbox> {
  const { Sandbox } = await sdk();
  return within(TIMING.call, `sandbox ${name}`, Sandbox.get({ name, ...parseVercelKey(apiKey) }));
}

/** The id of the image's snapshot, once its build has made it. Undefined while the builder does not exist or has not finished. */
async function imageSnapshot(apiKey: string, name: string): Promise<string | undefined> {
  try {
    return (await get(apiKey, name)).tags?.[IMAGE_TAG];
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

/** Waits until the sandbox has the wanted status. A running wait fails at once if Vercel has ended the sandbox. */
async function settled(apiKey: string, name: string, want: "running" | "stopped"): Promise<void> {
  await waitFor(`Vercel sandbox ${name} to be ${want}`, async () => {
    const sandbox = await get(apiKey, name);
    if (want === "running" && (sandbox.status === "failed" || sandbox.status === "aborted")) throw new Error(`Vercel sandbox ${name} is ${sandbox.status}`);
    return sandbox.status === want ? true : undefined;
  }, { timeoutMs: TIMING.call, pollMs: TIMING.poll });
}

/** Builds the image `name`: the recipe's steps run with sudo in a builder sandbox, which is saved and tagged, and deleted when the build fails. */
async function buildImage(apiKey: string, name: string, steps: string[], log: (line: string) => void): Promise<void> {
  if (await imageSnapshot(apiKey, name)) return;
  const { Sandbox } = await sdk();
  // A builder left by a build that failed, or whose worker died, holds no image: it goes before its name is used again.
  await get(apiKey, name).then(
    (old) => old.delete({ deleteOrphanSnapshots: true }),
    (err: unknown) => (isMissing(err) ? undefined : Promise.reject(err)),
  );
  // The builder's own session ends with the build's deadline, so a builder whose worker died does not keep running.
  const minutes = Math.min(TIMING.buildMinutes, settings.sessionMinutes);
  const builder = await within(TIMING.call, "a builder", Sandbox.create({
    ...parseVercelKey(apiKey),
    name,
    image: settings.image,
    architecture: settings.architecture,
    persistent: true,
    timeout: minutes * 60_000,
    ...(settings.region && { region: settings.region }),
  }));
  let built = false;
  try {
    await settled(apiKey, name, "running");
    for (const step of steps) {
      log(`$ ${step}`);
      await runIn(builder, step, true);
    }
    const snapshot = await builder.snapshot({ expiration: KEEP }); // stops the builder
    await builder.update({ tags: { [IMAGE_TAG]: snapshot.snapshotId } });
    built = true;
  } finally {
    if (!built) await builder.delete({ deleteOrphanSnapshots: true });
  }
}

const RECIPE = parseRecipe(DOCKERFILE);
/** One build per image name in this isolate: two creates at once share one build. */
const BUILDS = memoryBuildLock();

/** The agentbase image's name, built on the project first when it does not exist yet. */
async function agentbaseImage(apiKey: string): Promise<string> {
  await ensureImage(
    {
      hasImage: async (name) => (await imageSnapshot(apiKey, name)) !== undefined,
      buildImage: (name, steps, log) => buildImage(apiKey, name, steps, log),
    },
    RECIPE,
    { lock: BUILDS, timeoutMs: TIMING.build, pollMs: TIMING.buildPoll, log: console.log, progress: () => {} },
  );
  return RECIPE.image;
}

/** The driver the Worker calls for a Vercel machine. Each call takes the key the Worker opened from the vault. */
export const vercel: SandboxDriver = {
  supervisor: "process",
  timeout: { min: 1, max: null },
  sizes: SANDBOX_SIZES.vercel,
  // A stop drops the processes, so a resume starts the service loops again (machines.ts resumeSandbox).
  dropsProcesses: true,
  async check(apiKey): Promise<CheckOutcome> {
    let creds: VercelKey;
    try {
      creds = parseVercelKey(apiKey);
    } catch {
      return "refused";
    }
    try {
      const { Sandbox } = await sdk();
      await within(TIMING.call, "the key check", Sandbox.list({ ...creds, limit: 1 }));
      return "ok";
    } catch (err) {
      const status = statusOf(err);
      return status === 401 || status === 403 ? "refused" : "unavailable";
    }
  },
  async create(apiKey, { image, size, metadata }) {
    const name = image ?? (await agentbaseImage(apiKey));
    const snapshotId = await imageSnapshot(apiKey, name);
    if (!snapshotId) throw new Error(`the Vercel image ${name} has not been built`);
    const { Sandbox } = await sdk();
    const sandbox = await within(TIMING.call, "a sandbox create", Sandbox.create({
      ...parseVercelKey(apiKey),
      source: { type: "snapshot", snapshotId },
      persistent: true,
      timeout: settings.sessionMinutes * 60_000,
      tags: metadata,
      snapshotExpiration: KEEP,
      // Each stop saves the disk; only the newest save is the machine's, so the one before it is deleted.
      keepLastSnapshots: { count: 1, expiration: KEEP, deleteEvicted: true },
      ...(settings.region && { region: settings.region }),
      // Vercel's size is its vCPU count, with 2 GB of memory each (src/sandbox/sizes.ts VERCEL_SIZES).
      ...(size.cpu !== null && { resources: { vcpus: size.cpu } }),
    }));
    await settled(apiKey, sandbox.name, "running");
    return sandbox.name;
  },
  async pause(apiKey, id) {
    const sandbox = await get(apiKey, id);
    if (sandbox.status === "stopped") return;
    await sandbox.stop();
    await settled(apiKey, id, "stopped");
  },
  async resume(apiKey, id) {
    // Reading a persistent sandbox with resume starts its new session from the snapshot.
    const { Sandbox } = await sdk();
    const sandbox = await within(TIMING.call, `sandbox ${id} resume`, Sandbox.get({ name: id, resume: true, ...parseVercelKey(apiKey) }));
    if (sandbox.status !== "running") await settled(apiKey, id, "running");
  },
  async destroy(apiKey, id) {
    try {
      await (await get(apiKey, id)).delete({ deleteOrphanSnapshots: true });
    } catch (err) {
      if (!isMissing(err)) throw err; // already gone counts as destroyed
    }
  },
  async list(apiKey) {
    const { Sandbox } = await sdk();
    const pages = await within(TIMING.call, "the listing", Sandbox.list({ ...parseVercelKey(apiKey), limit: 100 }));
    const out: { id: string; state: ListedState; metadata: Record<string, string> }[] = [];
    for await (const page of pages.pages()) {
      for (const sandbox of page.sandboxes) {
        const state = LISTED[sandbox.status];
        if (state !== undefined) out.push({ id: sandbox.name, state, metadata: sandbox.tags ?? {} });
      }
    }
    return out;
  },
  run: async (apiKey, id, command) => runIn(await get(apiKey, id), command, false),
  async start(apiKey, id, command) {
    return parsePid(await runIn(await get(apiKey, id), backgroundCommand(command), false));
  },
  async publishPort(apiKey, id, port) {
    // Vercel routes only the ports a sandbox declares, and an update takes the whole list, so a new port is added to the ones it has.
    let sandbox = await get(apiKey, id);
    if (!sandbox.routes.some((route) => route.port === port)) {
      await sandbox.update({ ports: [...sandbox.routes.map((route) => route.port), port] });
      sandbox = await get(apiKey, id);
    }
    return sandbox.domain(port);
  },
  isGone: isMissing,
};
