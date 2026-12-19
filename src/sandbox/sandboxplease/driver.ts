// SandboxPlease, pinned to InstaBox. A sandbox is started on InstaBox through SandboxPlease's API and billed per second from prepaid
// credits, so no InstaBox subscription is needed. Routing is pinned to InstaBox with fallbacks off, so a sandbox never starts on
// another provider. SandboxPlease keeps no tag and no image name, so both are kept in the database (labels.ts). Its snapshots expire
// after seven days: an expired snapshot is not an image, so it is built again. A sandbox is booted from a snapshot at the snapshot's
// size, which is why images are sized (sizedImages).

import type { Config } from "../../config.ts";
import type { SandboxRecord } from "../record.ts";
import { imageName, sizedImage, TAG, type Driver, type ListedState } from "../adapter.ts";
import { runSteps } from "../provision.ts";
import { instabox } from "../instabox/index.ts";
import { ExecReply, SandboxListReply, SandboxObject, SandboxPleaseError, SnapshotObject, spCall } from "./client.ts";
import { dropLabel, forgetLabelled, idsLabelled, labelsOf, setLabel } from "./labels.ts";

/** The InstaBox sizes SandboxPlease offers, by vCPU, as a sandbox's `sandbox` field names them (catalog: `GET /v1/catalog`). */
const SIZE_NAME: Record<number, string> = { 1: "small", 2: "standard", 8: "large" };
/** The routing that keeps a sandbox on InstaBox. */
const PINNED = { only: [instabox.name], allow_fallbacks: false };
const MAX_LIFETIME_S = 86_400;
const DEFAULT_CPU = 2;

const sizeName = (cpu: number): string => {
  const name = SIZE_NAME[cpu];
  if (!name) throw new Error(`InstaBox has no size with ${cpu} vCPU`);
  return name;
};


const lifetime = (minutes: number) => Math.min(minutes * 60, MAX_LIFETIME_S);

/** every call takes the key the server opened for it; nothing is read from the environment. */
export function sandboxPleaseDriver(cfg: Config, apiKey: string, base: string): Driver {
  const callMs = cfg.timeouts.providerCallSeconds * 1000;
  const buildMs = cfg.timeouts.imageBuildMinutes * 60_000;
  const call = (method: string, path: string, body?: unknown, timeoutMs = callMs) => spCall(apiKey, method, path, { body, timeoutMs });

  /** A command in a sandbox, through SandboxPlease's exec. A non-zero exit throws, with the end of its output. */
  const run = async (id: string, command: string, timeoutS: number): Promise<string> => {
    const reply = ExecReply.parse(await call("POST", `/v1/sandboxes/${id}/exec`, { cmd: command, timeout: timeoutS }, (timeoutS + 30) * 1000));
    if (reply.exit_code !== 0) {
      throw new Error(`the command in sandbox ${id} exited ${reply.exit_code}: ${(reply.stderr || reply.stdout).trim().slice(-2000)}`);
    }
    return reply.stdout;
  };

  /** A snapshot's status, or "gone" when SandboxPlease no longer has it (an expired one answers 404). */
  const snapshotStatus = async (id: string): Promise<string> => {
    try {
      return SnapshotObject.parse(await call("GET", `/v1/snapshots/${id}`)).status;
    } catch (err) {
      if (err instanceof SandboxPleaseError && err.status === 404) return "gone";
      throw err;
    }
  };

  /** The snapshot saved under this image name that is still ready, if there is one. */
  const readySnapshot = async (name: string): Promise<string | null> => {
    for (const id of idsLabelled("snapshot", name)) {
      if ((await snapshotStatus(id)) === "ready") return id;
    }
    return null;
  };

  /** Waits until a snapshot is ready. One that ends up expired or deleted is an error; the build deadline bounds the wait. */
  const awaitReady = async (id: string): Promise<void> => {
    const deadline = Date.now() + buildMs;
    for (;;) {
      const status = SnapshotObject.parse(await call("GET", `/v1/snapshots/${id}`)).status;
      if (status === "ready") return;
      if (status === "expired" || status === "deleting" || status === "deleted") throw new Error(`snapshot ${id} ended as ${status}`);
      if (Date.now() > deadline) throw new Error(`snapshot ${id} still ${status} after ${buildMs / 60_000} minutes`);
      await new Promise((resolve) => setTimeout(resolve, cfg.timeouts.imagePollSeconds * 1000));
    }
  };

  return {
    async create(spec: SandboxRecord, tag: string) {
      const image = sizedImage(spec, base)?.name ?? imageName(spec, base);
      const snapshot = await readySnapshot(image);
      const timeout = lifetime(spec.timeout_minutes);
      let body: Record<string, unknown>;
      if (snapshot) {
        // A snapshot starts at its own size and provider, so the size and the routing are left out.
        body = { from_snapshot: snapshot, timeout };
      } else if (spec.image !== null) {
        // A template the caller named: it boots on InstaBox at the spec's size.
        body = { sandbox: spec.cpu !== null ? `${instabox.name}/${sizeName(spec.cpu)}` : instabox.name, provider: PINNED, template: spec.image, timeout };
      } else {
        throw new Error(`the image ${image} is not built on SandboxPlease: its build should have run first`);
      }
      const made = SandboxObject.parse(await call("POST", "/v1/sandboxes", body));
      setLabel("sandbox", made.id, tag);
      return made.id;
    },
    async hasImage(name: string) {
      return (await readySnapshot(name)) !== null;
    },
    async buildImage(name: string, steps: string[], log: (line: string) => void, size?: { cpu: number; memory_gib: number }) {
      // The builder is a sandbox of its own. It is not tagged, and its lifetime ends it if this process dies.
      const cpu = size?.cpu ?? DEFAULT_CPU;
      const builder = SandboxObject.parse(await call("POST", "/v1/sandboxes", { sandbox: `${instabox.name}/${sizeName(cpu)}`, provider: PINNED, timeout: lifetime(cfg.timeouts.imageBuildMinutes) }));
      try {
        await runSteps((command) => run(builder.id, command, cfg.timeouts.imageStepMinutes * 60), steps, log);
        if (await readySnapshot(name)) return; // another worker saved the name first
        // The steps have all finished, so nothing writes to the builder's disk while it is saved.
        const snapshot = SnapshotObject.parse(await call("POST", `/v1/sandboxes/${builder.id}/snapshot`, undefined, buildMs));
        await awaitReady(snapshot.id);
        forgetLabelled("snapshot", name); // an expired snapshot that carried this name is no longer the image
        setLabel("snapshot", snapshot.id, name);
      } finally {
        // The builder's lifetime ends it anyway, so a failed delete here is not an error of the build.
        await call("DELETE", `/v1/sandboxes/${builder.id}`).catch(() => undefined);
      }
    },
    async list() {
      const tags = labelsOf("sandbox");
      return SandboxListReply.parse(await call("GET", "/v1/sandboxes")).data.flatMap((s) => {
        if (s.status === "killed") return [];
        const state: ListedState | undefined = s.status === "running" ? "running" : s.status === "paused" ? "paused" : undefined;
        const label = tags.get(s.id);
        const sandboxTags: Record<string, string> = label ? { [TAG]: label } : {};
        return [{ id: s.id, tags: sandboxTags, ...(state && { state }) }];
      });
    },
    isGone: (err: unknown) => err instanceof SandboxPleaseError && err.status === 404,
    exec: (id: string, command: string) => run(id, command, cfg.timeouts.providerCallSeconds),
    async suspend(id: string) {
      await call("POST", `/v1/sandboxes/${id}/pause`);
    },
    async resume(id: string) {
      await call("POST", `/v1/sandboxes/${id}/resume`);
    },
    async destroy(id: string) {
      try {
        await call("DELETE", `/v1/sandboxes/${id}`);
      } catch (err) {
        // Gone already: its tag has nothing left to find. Any other failure keeps the tag, since the sandbox may still run.
        if (err instanceof SandboxPleaseError && err.status === 404) dropLabel("sandbox", id);
        throw err;
      }
      dropLabel("sandbox", id);
    },
    sizedImages: true,
    dropsProcesses: true,
  };
}
