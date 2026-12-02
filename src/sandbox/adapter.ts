// The sandbox adapter (P3.1 D2). A provider SDK supplies six calls (a Driver); everything else a turn needs (start a
// detached process, read its log from a byte offset, check it, kill it) is plain shell run through the driver's `exec`.
// So a provider needs no process or file API of its own, and adding one means writing one Driver.

import { z } from "zod";
import type { SandboxSpec } from "../agent-spec/index.ts";
import type { SandboxAdapter } from "../worker/ports.ts";

/** L1: the provider tag that carries the machine row id. */
export const TAG = "agentbase_machine";
/** A machine row id is a uuid, so a tag that is not one belongs to no machine (the sweep and adoption ignore it). */
const MachineId = z.uuid();

export type Driver = Pick<SandboxAdapter, "create" | "suspend" | "resume" | "destroy"> & {
  /** Every sandbox at the provider with its tags, labels or metadata. */
  list(): Promise<{ id: string; tags: Record<string, string> }[]>;
  /** Runs a shell command to completion and returns its stdout. Throws on a non-zero exit. */
  exec(id: string, command: string): Promise<string>;
};

export const Config = z.object({
  /** P6.1 D3: lowercase letters, digits and dashes, the characters every provider's image name accepts. */
  AGENTBASE_IMAGE_TAG: z.string().regex(/^[a-z0-9-]+$/),
  /** Provider-side safety net (P3.1 D4): the provider pauses or stops a sandbox nobody has touched for this long. */
  AGENTBASE_SAFETY_NET_MINUTES: z.coerce.number().int().positive().default(60),
});
export type Config = z.infer<typeof Config>;

/** The snapshot or template a sandbox starts from: the spec's own image, else the base image `agentbase-<tag>` (P6.1 D3). */
export const imageName = (spec: Pick<SandboxSpec, "image">, tag: string) => spec.image ?? `agentbase-${tag}`;

const Key = z.string().regex(/^[\w-]+$/); // it becomes part of a path in a shell command
const Pid = z.coerce.number().int().positive();
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export function shellAdapter(driver: Driver, imageTag: string): SandboxAdapter {
  const { exec } = driver;
  return {
    imageTag,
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
