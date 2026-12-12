// The sandbox adapter (P3.1 D2). A provider SDK supplies six calls (a Driver); everything else a turn needs (start a
// detached process, read its log from a byte offset, check it, kill it) is plain shell run through the driver's `exec`.
// So a provider needs no process or file API of its own, and adding one means writing one Driver.

import { z } from "zod";
import type { SandboxRecord } from "./record.ts";
import type { OpenPty } from "./pty.ts";
import type { SandboxAdapter } from "../worker/ports.ts";
import { ensureImage, type ImageBuilder, type Recipe } from "./provision.ts";

/** L1: the provider tag that carries the machine row id. */
export const TAG = "agentbase_machine";
/** A machine row id is a uuid, so a tag that is not one belongs to no machine (the sweep and adoption ignore it). */
const MachineId = z.uuid();

export type Driver = Pick<SandboxAdapter, "create" | "suspend" | "resume" | "destroy"> & {
  /** Every sandbox at the provider with its tags, labels or metadata. */
  list(): Promise<{ id: string; tags: Record<string, string> }[]>;
  /** Runs a shell command to completion and returns its stdout. Throws on a non-zero exit. */
  exec(id: string, command: string): Promise<string>;
  /** A terminal in the sandbox, for the panes command. Optional: a provider without one has no panes. */
  openPty?: OpenPty;
} &(ImageBuilder | { [K in keyof ImageBuilder]?: never }); // a provider with no Dockerfile build (E2B, Daytona) has neither member

export const Config = z.object({
  /** Provider-side safety net (P3.1 D4): the provider pauses or stops a sandbox nobody has touched for this long. */
  AGENTBASE_SAFETY_NET_MINUTES: z.coerce.number().int().positive().default(60),
  /** A base-image build that has run this long is dead: nobody waits for it and another may start. */
  AGENTBASE_IMAGE_BUILD_MINUTES: z.coerce.number().int().positive().default(30),
  /** The longest one step of a base-image build may run. */
  AGENTBASE_IMAGE_STEP_MINUTES: z.coerce.number().int().positive().default(10),
  /** How often a worker looks for another worker's build to finish. */
  AGENTBASE_IMAGE_POLL_SECONDS: z.coerce.number().int().positive().default(15),
  /** The longest one provider call may take (create, resume, list, a command). One that does not answer fails the turn. */
  AGENTBASE_PROVIDER_CALL_SECONDS: z.coerce.number().int().positive().default(120),
  /** The InstaBox template a base snapshot is built on. It must provide Node 22 and apt. */
  INSTABOX_BASE_TEMPLATE: z.string().min(1).default("universal"),
  /** P16.1 D4: how long a device's daemon may take to answer one command before the device counts as offline. */
  AGENTBASE_DEVICE_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  /** P16.1 D4: how often the driver reads a queued command's reply. */
  AGENTBASE_DEVICE_POLL_MS: z.coerce.number().int().positive().default(200),
});
export type Config = z.infer<typeof Config>;

/** The snapshot or template a sandbox starts from: the spec's own image, else the base image named by the recipe (P6.1 D3). */
export const imageName = (spec: Pick<SandboxRecord, "image">, base: string) => spec.image ?? base;

const Key = z.string().regex(/^[\w-]+$/); // it becomes part of a path in a shell command
const Pid = z.coerce.number().int().positive();
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** A provider call that did not answer in time. The SDKs set no deadline of their own, and a call left waiting holds a worker for good. */
export class ProviderTimeoutError extends Error {}

/** `fn`, failing with ProviderTimeoutError once `ms` has passed. */
const within = <A extends unknown[], R>(ms: number, name: string, fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProviderTimeoutError(`the sandbox provider did not answer ${name} in ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([fn(...args), late]);
  } finally {
    clearTimeout(timer);
  }
};

export function shellAdapter(raw: Driver, recipe: Recipe, cfg: Config): SandboxAdapter {
  const limit = cfg.AGENTBASE_PROVIDER_CALL_SECONDS * 1000;
  // A build has its own deadline (AGENTBASE_IMAGE_BUILD_MINUTES), so buildImage is left as it is.
  const driver: Driver = {
    ...raw,
    create: within(limit, "create", raw.create),
    suspend: within(limit, "suspend", raw.suspend),
    resume: within(limit, "resume", raw.resume),
    destroy: within(limit, "destroy", raw.destroy),
    list: within(limit, "list", raw.list),
    exec: within(limit, "a command", raw.exec),
    ...(raw.hasImage && { hasImage: within(limit, "an image lookup", raw.hasImage) }),
  } as Driver;
  const { exec } = driver;
  return {
    imageTag: recipe.image,
    // A spec with its own image is the caller's to provide: only the service's base image is built.
    ensureImage: driver.buildImage && (async (spec, lock, progress) => {
      if (spec.image !== null) return;
      await ensureImage(driver, recipe, {
        lock, progress, log: console.log, timeoutMs: cfg.AGENTBASE_IMAGE_BUILD_MINUTES * 60_000, pollMs: cfg.AGENTBASE_IMAGE_POLL_SECONDS * 1000,
      });
    }),
    create: driver.create,
    suspend: driver.suspend,
    resume: driver.resume,
    destroy: driver.destroy,
    async list() {
      return (await driver.list()).flatMap(({ id, tags }) => {
        const machine = MachineId.safeParse(tags[TAG]);
        return machine.success ? [{ id, tag: machine.data }] : [];
      });
    },
    async start(id, command, key) {
      const logPath = `/tmp/agentbase/${Key.parse(key)}.log`;
      // setsid makes the process its own group leader, so the pid is also the group id and kill reaches its children.
      const out = await exec(id, `mkdir -p /tmp/agentbase; setsid sh -c ${quote(command)} >${logPath} 2>&1 </dev/null & echo $!`);
      return { pid: String(Pid.parse(out.trim())), logPath };
    },
    async poll(id, pid, path, offset) {
      // One command, so one provider call. Liveness is checked first, then the bytes are read, so a process seen to have
      // exited has all its output in the chunk. A process that exited but was not reaped shows state Z: that is not alive.
      const out = await exec(id, `ps -o stat= -p ${Pid.parse(pid)} | grep -qv '^Z' && echo 1 || echo 0; tail -c +${offset + 1} ${quote(path)} | base64 -w0`);
      const end = out.indexOf("\n");
      return { alive: out.slice(0, end).trim() === "1", chunk: Buffer.from(out.slice(end + 1), "base64") };
    },
    async kill(id, pid) {
      await exec(id, `kill -- -${Pid.parse(pid)} 2>/dev/null; true`);
    },
  };
}
