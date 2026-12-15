// Agent37 (https://www.agent37.com/docs/agents-api). An instance is a Linux sandbox made from a template. Sleep keeps its memory and its
// processes, and a start or a command wakes it. The image is a template saved from the recipe the first time a connection needs it
// (provision.ts), in a builder instance of its own; its build steps run as root, which is the one user Agent37 lets a command name.

import type { Config } from "../../config.ts";
import { imageName, TAG, type Driver, type ListedState } from "../adapter.ts";
import { PortAddress } from "../port.ts";
import { runSteps } from "../provision.ts";
import { waitFor } from "../wait.ts";
import { Agent37Error, agent37Client, agent37Options, type Agent37Status } from "./client.ts";

/** The states a listing reports. An instance between states (starting, waking, stopping, ...) reports none: the next sync reads it again. */
const STATES: Partial<Record<string, ListedState>> = { running: "running", sleeping: "paused", stopped: "paused" } satisfies Partial<Record<Agent37Status, ListedState>>;
/** States an instance does not come back from. */
const ENDED = new Set<string>(["failed", "deleting", "deleted"] satisfies Agent37Status[]);

/** P8.1 D5: the client is built with the key the worker opened for it; nothing is read from the environment. */
export function agent37Driver(cfg: Config, apiKey: string, base: string): Driver {
  const agent37 = agent37Client(cfg.agent37, apiKey, agent37Options(cfg));
  const instance = (template: string, extra: { resources?: { cpu: number; memory: number }; metadata?: Record<string, string> } = {}) =>
    agent37.create({ template, type: cfg.agent37.type, region: cfg.agent37.region, ...extra });
  const running = (id: string) =>
    waitFor(`Agent37 instance ${id} to run`, async () => {
      const { status } = await agent37.get(id);
      if (ENDED.has(status)) throw new Error(`Agent37 instance ${id} is ${status}`);
      return status === "running" ? true : undefined;
    }, { timeoutMs: cfg.timeouts.providerCallSeconds * 1000, pollMs: cfg.timeouts.sandboxPollMs });
  const run = async (id: string, command: string, user?: "root") => {
    const { exit_code, stdout, stderr, truncated } = await agent37.exec(id, command, user);
    if (exit_code !== 0) throw new Error(`exit ${exit_code}: ${stderr}`);
    // A cut output would read as a whole one, so it is an error: a turn's log is read in chunks well under the 512 KB cap (sandbox.pollChunkBytes).
    if (truncated) throw new Error(`Agent37 cut the output of the command in instance ${id}`);
    return stdout;
  };
  const hasImage = async (name: string) => (await agent37.template(name))?.status === "ready";
  return {
    async create(spec, tag) {
      // Agent37 takes memory in GB, the record's unit. With no size the template's own shape applies.
      const resources = spec.cpu !== null && spec.memory_gib !== null ? { cpu: spec.cpu, memory: spec.memory_gib } : undefined;
      return (await instance(imageName(spec, base), { ...(resources && { resources }), metadata: { [TAG]: tag } })).id;
    },
    hasImage,
    async buildImage(name, steps, log) {
      const builder = await instance(cfg.agent37.template);
      try {
        await runSteps((command) => run(builder.id, command, "root"), steps, log);
        if (await hasImage(name)) return;
        await agent37.snapshot(builder.id, name);
        await waitFor(`the Agent37 template ${name}`, async () => {
          const template = await agent37.template(name);
          if (template?.status === "failed") throw new Error(`the Agent37 template ${name} failed`);
          return template?.status === "ready" ? true : undefined;
        }, { timeoutMs: cfg.timeouts.imageBuildMinutes * 60_000, pollMs: cfg.timeouts.imagePollSeconds * 1000 });
      } finally {
        await agent37.delete(builder.id); // saved, or the name was taken, or the build failed: the builder is not needed any more
      }
    },
    async list() {
      return (await agent37.list()).map((i) => {
        // Agent37 stores metadata as given; only its text values can be tags.
        const tags = Object.fromEntries(Object.entries(i.metadata ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
        const state = STATES[i.status];
        return { id: i.id, tags, ...(state && { state }) };
      });
    },
    isGone: (err) => err instanceof Agent37Error && err.status === 404,
    // A command runs as the instance's default user, who has no sudo; system steps (an ADE's install) name root, as the build does.
    exec: (id, command) => run(id, command),
    execAsRoot: (id, command) => run(id, command, "root"),
    async publishPort(id, port) {
      // Public, as the other providers publish a port: the port's own protocol (T3 Code's DPoP, for one) is what checks a caller.
      return PortAddress.parse({ url: await agent37.publishPort(id, port), port });
    },
    async suspend(id) {
      await agent37.sleep(id);
    },
    async resume(id) {
      const { status } = await agent37.get(id);
      if (status === "running") return;
      if (ENDED.has(status)) throw new Agent37Error(404, "not_found", `instance ${id} is ${status}`);
      await agent37.start(id);
      await running(id);
    },
    async destroy(id) {
      await agent37.delete(id);
    },
  };
}
