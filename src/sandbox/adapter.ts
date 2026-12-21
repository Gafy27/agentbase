// The sandbox adapter. A provider SDK supplies six calls (a Driver); everything else a turn needs (start a
// detached process, read its log from a byte offset, check it, kill it) is plain shell run through the driver's `exec`.
// So a provider needs no process or file API of its own, and adding one means writing one Driver.

import { z } from "zod";
import type { Config } from "../config.ts";
import type { SandboxRecord } from "./record.ts";
import type { OpenPty } from "./pty.ts";
import { attachKindOf, type SshCredentials } from "./attach.ts";
import { SandboxGoneError, type SandboxAdapter } from "../ports.ts";
import { ensureImage, type ImageBuilder, type ImageSize, type Recipe, type Target } from "./provision.ts";
import { asRoot, quote } from "./shell.ts";
import { waitFor } from "./wait.ts";
import { REVIVE_LOOPS_SCRIPT } from "../ades/core.ts";
import type { PortAddress } from "./port.ts";

/** Providers size memory in MiB or GiB; a record names GiB. */
export const MIB_PER_GIB = 1024;

/** the provider tag that carries the machine row id. */
export const TAG = "agentbase_machine";
/** A machine row id is a uuid, so a tag that is not one belongs to no machine (a listing ignores it). */
const MachineId = z.uuid();

/** A sandbox's state as a listing reports it. A provider reports only the states it is sure of; one between states reports none. */
export type ListedState = "running" | "paused";

export type Driver = Pick<SandboxAdapter, "create" | "suspend" | "resume" | "destroy"> & {
  /**
   * True for the provider's own error that says the sandbox no longer exists. shellAdapter turns it into SandboxGoneError on every call
   * that names a sandbox, and a destroy of a sandbox that is already gone succeeds. A driver maps nothing itself.
   */
  isGone(err: unknown): boolean;
  /** Every sandbox at the provider with its tags, labels or metadata. */
  list(): Promise<{ id: string; tags: Record<string, string>; state?: ListedState }[]>;
  /** Runs a shell command to completion and returns its stdout. Throws on a non-zero exit. */
  exec(id: string, command: string): Promise<string>;
  /** Writes a text file at an absolute path through the provider's file API. Optional: without it a login is placed by a command (SandboxAdapter.writeFile). */
  writeFile?(id: string, path: string, text: string): Promise<void>;
  /**
   * Runs a shell command as root, the way exec does. Optional: a provider whose API can name the user a command runs as has it, so a
   * sandbox user without sudo (Agent37's) still gets its system steps done. Without it, runAsRoot goes through the sandbox user (asRoot).
   */
  execAsRoot?(id: string, command: string): Promise<string>;
  /** A terminal in the sandbox (the `pty` attach category). Optional: a provider without one is not in that category. */
  openPty?: OpenPty;
  /** A port of the sandbox published at an address a computer reaches (src/sandbox/port.ts). Optional: a provider that cannot publish one leaves it out. */
  publishPort?: (id: string, port: number) => Promise<PortAddress>;
  /** ssh credentials for a public key (the `ssh` attach category). Optional, as openPty is. */
  sshCredentials?: (id: string, publicKey: string, ttlSeconds: number) => Promise<SshCredentials>;
  /**
   * Runs the recipe's steps in a sandbox the driver just created, for a provider that cannot save an image (SandboxPlease). Optional:
   * a provider that builds images leaves it out. A failure destroys the new sandbox, so no half-set-up sandbox is left running.
   */
  prepare?(id: string, steps: string[], log: (line: string) => void): Promise<void>;
  /** True for a provider whose image fixes the size its sandboxes get (E2B): each size needs its own image (sizedImage). */
  sizedImages?: boolean;
  /**
   * True for a provider whose stopped sandbox comes back with its disk and without its processes. Its resume then starts again the
   * process-supervised service loops whose process is gone (REVIVE_LOOPS_SCRIPT), so a paired ADE answers again without a new pairing.
   */
  dropsProcesses?: boolean;
} &(ImageBuilder | { [K in keyof ImageBuilder]?: never }); // a provider whose image is built from image/Dockerfile has both members; one without has neither


export { asRoot } from "./shell.ts";

/** The root exec a driver offers: its own when it has one, else its exec through asRoot. */
export const rootExec = (driver: Pick<Driver, "exec" | "execAsRoot">) =>
  driver.execAsRoot ? (id: string, command: string) => driver.execAsRoot!(id, command) : (id: string, command: string) => driver.exec(id, asRoot(command));

/** The snapshot or template a sandbox starts from: the spec's own image, else the base image named by the recipe. */
export const imageName = (spec: Pick<SandboxRecord, "image">, base: string) => spec.image ?? base;

/**
 * The sized image a spec starts from, for a provider with `sizedImages`: a spec with no image of its own and a size gets the base
 * image's name with the size on it, and the size to build it at. Null otherwise. create and the image build both name it here.
 */
export function sizedImage(spec: Pick<SandboxRecord, "image" | "cpu" | "memory_gib">, base: string): (Target & { size: ImageSize }) | null {
  if (spec.image !== null || spec.cpu == null || spec.memory_gib == null) return null;
  const size = { cpu: spec.cpu, memory_gib: spec.memory_gib };
  return { name: `${base}-${size.cpu}x${size.memory_gib}`, size };
}

const Key = z.string().regex(/^[\w-]+$/); // it becomes part of a path in a shell command
const Pid = z.coerce.number().int().positive();
export { quote } from "./shell.ts";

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

/** `fn`, with the provider's own "no such sandbox" error (Driver.isGone) thrown as SandboxGoneError. The first argument is the sandbox id. */
const mapGone = <A extends [string, ...unknown[]], R>(isGone: Driver["isGone"], fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
  try {
    return await fn(...args);
  } catch (err) {
    throw !(err instanceof SandboxGoneError) && isGone(err) ? new SandboxGoneError(`sandbox ${args[0]} is gone`, { cause: err }) : err;
  }
};

export function shellAdapter(raw: Driver, recipe: Recipe, cfg: Config): SandboxAdapter {
  const limit = cfg.timeouts.providerCallSeconds * 1000;
  const sandboxCall = <A extends [string, ...unknown[]], R>(name: string, fn: (...args: A) => Promise<R>) => mapGone(raw.isGone, within(limit, name, fn));
  // A build has its own deadline (timeouts.imageBuildMinutes), so buildImage is left as it is.
  const driver: Driver = {
    ...raw,
    create: within(limit, "create", raw.create),
    suspend: sandboxCall("suspend", raw.suspend),
    resume: raw.dropsProcesses
      ? async (id: string) => {
          await sandboxCall("resume", raw.resume)(id);
          await sandboxCall("a service restart", raw.exec)(id, REVIVE_LOOPS_SCRIPT);
        }
      : sandboxCall("resume", raw.resume),
    // Destroying a sandbox the provider no longer has leaves it as the caller wants it: gone.
    destroy: async (id: string) => {
      try {
        await within(limit, "destroy", raw.destroy)(id);
      } catch (err) {
        if (!raw.isGone(err)) throw err;
      }
    },
    list: within(limit, "list", raw.list),
    exec: sandboxCall("a command", raw.exec),
    ...(raw.writeFile && { writeFile: sandboxCall("a file write", raw.writeFile) }),
    ...(raw.execAsRoot && { execAsRoot: sandboxCall("a root command", raw.execAsRoot) }),
    ...(raw.publishPort && { publishPort: sandboxCall("a port publish", raw.publishPort) }),
    ...(raw.sshCredentials && { sshCredentials: sandboxCall("ssh credentials", raw.sshCredentials) }),
    // A pty stays open as long as the caller wants, so only its opening is bounded.
    ...(raw.openPty && { openPty: sandboxCall("a terminal", raw.openPty) }),
    ...(raw.hasImage && { hasImage: within(limit, "an image lookup", raw.hasImage) }),
  } as Driver;
  /** The most log bytes one poll reads: a provider caps a command's output, and the chunk travels as base64 (4/3 its size). */
  const chunkBytes = cfg.sandbox.pollChunkBytes;
  const { exec } = driver;
  return {
    imageTag: recipe.image,
    // A spec with its own image is the caller's to provide: only the service's base image is built, and for a sized provider the
    // sized image of the spec's size after it. Each build has the image build's deadline (timeouts.imageBuildMinutes).
    ensureImage: driver.buildImage && (async (spec, lock, progress) => {
      if (spec.image !== null) return;
      const options = {
        lock, progress, log: console.log, timeoutMs: cfg.timeouts.imageBuildMinutes * 60_000, pollMs: cfg.timeouts.imagePollSeconds * 1000,
      };
      await ensureImage(driver, recipe, options);
      const sized = raw.sizedImages ? sizedImage(spec, recipe.image) : null;
      if (sized) await ensureImage(driver, recipe, options, sized);
    }),
    // A spec with its own image gets no steps: the caller's template is the sandbox as it is.
    create: driver.prepare ? async (spec: SandboxRecord, tag: string) => {
      const id = await driver.create(spec, tag);
      if (spec.image !== null) return id;
      try {
        await driver.prepare!(id, recipe.steps, console.log);
      } catch (err) {
        await driver.destroy(id).catch(() => undefined);
        throw err;
      }
      return id;
    } : driver.create,
    suspend: driver.suspend,
    resume: driver.resume,
    destroy: driver.destroy,
    async list() {
      return (await driver.list()).flatMap(({ id, tags, state }) => {
        const machine = MachineId.safeParse(tags[TAG]);
        return machine.success ? [{ id, tag: machine.data, ...(state && { state }) }] : [];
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
      // At most chunkBytes are read: a full chunk may have more behind it, so it reads as alive and the caller polls again for the rest.
      const out = await exec(id, `ps -o stat= -p ${Pid.parse(pid)} | grep -qv '^Z' && echo 1 || echo 0; tail -c +${offset + 1} ${quote(path)} | head -c ${chunkBytes} | base64 -w0`);
      const end = out.indexOf("\n");
      const chunk = Buffer.from(out.slice(end + 1), "base64");
      return { alive: out.slice(0, end).trim() === "1" || chunk.length >= chunkBytes, chunk };
    },
    async kill(id, pid) {
      await exec(id, `kill -- -${Pid.parse(pid)} 2>/dev/null; true`);
    },
    run: (id, command) => exec(id, command),
    ...(driver.writeFile && { writeFile: driver.writeFile }),
    runAsRoot: rootExec(driver),
    // The published URL answers once the proxy routes to the service. Any HTTP response counts: a service may answer 404 on its root path
    // (Orca does), and the caller only asks this after the service's own local readiness check has passed (pairService → runService).
    // Only a network failure, where the proxy has no route yet, keeps waiting.
    awaitReachable: (url) =>
      waitFor(`${url} to answer`, async () => {
        try {
          await fetch(url, { signal: AbortSignal.timeout(limit) });
          return true;
        } catch {
          return undefined;
        }
      }, { timeoutMs: cfg.timeouts.providerCallSeconds * 1000, pollMs: cfg.timeouts.sandboxPollMs }).then(() => undefined),
    // A provider in neither attach category leaves these undefined, and the caller must say so rather than fall back.
    attach: attachKindOf(raw),
    ...(driver.openPty && { openPty: driver.openPty }),
    ...(driver.sshCredentials && { sshCredentials: driver.sshCredentials }),
    ...(driver.publishPort && { publishPort: driver.publishPort }),
  };
}
