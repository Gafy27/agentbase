// The Vercel driver against a fake of the SDK (vi.mock): what it asks of Vercel, how it reads each answer, and what it leaves behind when
// a build fails. Nothing here reaches Vercel. The live run (npm run test:live -- vercel) is the proof that the SDK answers as the fake does.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REVIVE_LOOPS_SCRIPT } from "../../src/ades/core";
import { parseRecipe } from "../../src/sandbox/image";
import { resumeSandbox } from "../src/machines";
import type { SandboxDriver } from "../src/e2b";
import { vercel } from "../src/vercel";
import DOCKERFILE from "../src/image.generated";

const fake = vi.hoisted(() => {
  /** The SDK's error: its HTTP response carries the status. */
  class APIError extends Error {
    response: Response;
    constructor(status: number) {
      super(`status ${status}`);
      this.response = new Response("{}", { status });
    }
  }
  const store = new Map<string, any>();
  const log: { op: string; args: any }[] = [];
  const state = { listError: undefined as unknown, failCommands: false };

  /** A sandbox as the SDK hands it back: its members, each call logged. */
  const sandbox = (name: string, over: Record<string, unknown> = {}): any => {
    const s: any = { name, status: "running", tags: {}, routes: [], stdout: "out", stderr: "", exitCode: 0, ...over };
    s.runCommand = async (opts: unknown) => {
      log.push({ op: "runCommand", args: { name, ...(opts as object) } });
      const exitCode = state.failCommands ? 2 : s.exitCode;
      return { exitCode, stdout: async () => s.stdout, stderr: async () => (state.failCommands ? "boom" : s.stderr) };
    };
    s.snapshot = async (opts: unknown) => {
      log.push({ op: "snapshot", args: { name, ...(opts as object) } });
      s.status = "stopped";
      return { snapshotId: `snap_${name}` };
    };
    s.update = async (opts: { tags?: Record<string, string>; ports?: number[] }) => {
      log.push({ op: "update", args: { name, ...opts } });
      if (opts.tags) s.tags = { ...s.tags, ...opts.tags };
      if (opts.ports) s.routes = opts.ports.map((port) => ({ port }));
    };
    s.delete = async (opts: unknown) => {
      log.push({ op: "delete", args: { name, ...(opts as object) } });
      store.delete(name);
    };
    s.stop = async () => {
      log.push({ op: "stop", args: { name } });
      s.status = "stopped";
    };
    s.domain = (port: number) => `https://${name}-${port}.vercel.run`;
    return s;
  };

  class Sandbox {
    static async create(params: any) {
      log.push({ op: "create", args: params });
      const name: string = params.name ?? `sbx-${store.size + 1}`;
      const made = sandbox(name, { tags: params.tags ?? {} });
      store.set(name, made);
      return made;
    }
    static async get(params: any) {
      log.push({ op: "get", args: params });
      const found = store.get(params.name);
      if (!found) throw new APIError(404);
      if (params.resume && found.status === "stopped") found.status = "running";
      return found;
    }
    static async list(params: any) {
      log.push({ op: "list", args: params });
      if (state.listError !== undefined) throw state.listError;
      return {
        pages: async function* () {
          yield { sandboxes: [...store.values()].map((s) => ({ name: s.name, status: s.status, tags: s.tags })) };
        },
      };
    }
  }
  return { APIError, Sandbox, store, log, state, sandbox };
});

vi.mock("@vercel/sandbox", () => ({ Sandbox: fake.Sandbox, APIError: fake.APIError }));

const KEY = JSON.stringify({ teamId: "team_1", projectId: "prj_1", token: "tok_NOTAREALTOKEN" });
const recipe = parseRecipe(DOCKERFILE);
const ops = (op: string) => fake.log.filter((entry) => entry.op === op).map((entry) => entry.args);

beforeEach(() => {
  fake.store.clear();
  fake.log.length = 0;
  fake.state.listError = undefined;
  fake.state.failCommands = false;
});

describe("vercel check", () => {
  it("a key that is not a team, a project and a token is refused without a call to Vercel", async () => {
    expect(await vercel.check("vcp_secret")).toBe("refused");
    expect(fake.log).toHaveLength(0);
  });

  it("a listing that answers is ok; 401 and 403 are refused; any other failure is unavailable", async () => {
    expect(await vercel.check(KEY)).toBe("ok");
    fake.state.listError = new fake.APIError(401);
    expect(await vercel.check(KEY)).toBe("refused");
    fake.state.listError = new fake.APIError(403);
    expect(await vercel.check(KEY)).toBe("refused");
    fake.state.listError = new fake.APIError(500);
    expect(await vercel.check(KEY)).toBe("unavailable");
  });
});

describe("vercel create", () => {
  it("a machine starts from the image's snapshot as a persistent sandbox tagged with its row, keeping only its newest save", async () => {
    fake.store.set("agentbase-img", fake.sandbox("agentbase-img", { status: "stopped", tags: { agentbase_image: "snap_9" } }));
    const id = await vercel.create(KEY, { image: "agentbase-img", size: { cpu: null, memory_gib: null }, timeoutMinutes: 30, metadata: { agentbase_machine: "m1" } });
    expect(id).toMatch(/^sbx-/);
    expect(ops("create").at(-1)).toMatchObject({
      teamId: "team_1",
      projectId: "prj_1",
      source: { type: "snapshot", snapshotId: "snap_9" },
      persistent: true,
      tags: { agentbase_machine: "m1" },
      snapshotExpiration: 0,
      keepLastSnapshots: { count: 1, expiration: 0, deleteEvicted: true },
    });
  });

  it("an image that has not been built is refused", async () => {
    await expect(vercel.create(KEY, { image: "agentbase-missing", size: { cpu: null, memory_gib: null }, timeoutMinutes: 30, metadata: {} })).rejects.toThrow("has not been built");
  });

  it("with no image, the agentbase image is built in a builder with sudo steps, saved and tagged; the machine starts from that snapshot", async () => {
    const id = await vercel.create(KEY, { size: { cpu: null, memory_gib: null }, timeoutMinutes: 30, metadata: {} });
    expect(id).toMatch(/^sbx-/);
    const builder = ops("create").find((args) => args.name === recipe.image);
    expect(builder).toMatchObject({ image: "vercel/sandbox/universal", architecture: "amd64", persistent: true });
    const steps = ops("runCommand").filter((args) => args.name === recipe.image);
    expect(steps.every((args) => args.sudo === true)).toBe(true);
    expect(steps.map((args) => args.args[1])).toEqual(recipe.steps);
    expect(ops("snapshot")).toEqual([{ name: recipe.image, expiration: 0 }]);
    expect(ops("update")).toContainEqual({ name: recipe.image, tags: { agentbase_image: `snap_${recipe.image}` } });
    expect(ops("create").at(-1)).toMatchObject({ source: { type: "snapshot", snapshotId: `snap_${recipe.image}` } });
  });

  it("a failed step deletes the builder, and the build fails rather than leaving a half-built image", async () => {
    fake.state.failCommands = true;
    await expect(vercel.create(KEY, { size: { cpu: null, memory_gib: null }, timeoutMinutes: 30, metadata: {} })).rejects.toThrow();
    expect(ops("delete")).toContainEqual({ name: recipe.image, deleteOrphanSnapshots: true });
    expect(ops("snapshot")).toHaveLength(0);
    expect(fake.store.has(recipe.image)).toBe(false);
  });
});

describe("vercel lifecycle", () => {
  it("pause stops the sandbox; resume reads it with resume and waits for it to run", async () => {
    fake.store.set("sbx-a", fake.sandbox("sbx-a"));
    await vercel.pause(KEY, "sbx-a");
    expect(fake.store.get("sbx-a").status).toBe("stopped");
    await vercel.resume(KEY, "sbx-a", 30);
    expect(fake.store.get("sbx-a").status).toBe("running");
    expect(ops("get").at(-1)).toMatchObject({ name: "sbx-a", resume: true });
  });

  it("destroy of a sandbox already gone counts as destroyed; Vercel's missing answer is gone and another failure is not", async () => {
    await vercel.destroy(KEY, "no-such-sandbox");
    expect(vercel.isGone(new fake.APIError(404))).toBe(true);
    expect(vercel.isGone(new fake.APIError(410))).toBe(true);
    expect(vercel.isGone(new fake.APIError(500))).toBe(false);
    expect(vercel.isGone(new Error("x"))).toBe(false);
  });

  it("list reads each sandbox's state with its tags: a transitional one reports where it is heading, and a failed one is left out", async () => {
    fake.store.set("a", fake.sandbox("a", { status: "running", tags: { agentbase_machine: "m1" } }));
    fake.store.set("b", fake.sandbox("b", { status: "stopped" }));
    fake.store.set("c", fake.sandbox("c", { status: "pending" }));
    fake.store.set("d", fake.sandbox("d", { status: "failed" }));
    expect(await vercel.list(KEY)).toEqual([
      { id: "a", state: "running", metadata: { agentbase_machine: "m1" } },
      { id: "b", state: "paused", metadata: {} },
      { id: "c", state: "running", metadata: {} },
    ]);
  });
});

describe("vercel commands", () => {
  it("run returns the command's stdout; a non-zero exit throws with its stderr", async () => {
    fake.store.set("sbx-a", fake.sandbox("sbx-a", { stdout: "hi\n" }));
    expect(await vercel.run(KEY, "sbx-a", "echo hi", 30)).toBe("hi\n");
    fake.store.set("sbx-b", fake.sandbox("sbx-b", { exitCode: 2, stderr: "no such file" }));
    await expect(vercel.run(KEY, "sbx-b", "cat nope", 30)).rejects.toThrow("exit 2: no such file");
  });

  it("start runs the command detached and returns the pid the shell printed", async () => {
    fake.store.set("sbx-a", fake.sandbox("sbx-a", { stdout: "4242\n" }));
    expect(await vercel.start(KEY, "sbx-a", "claude -p hi", 30)).toBe(4242);
    const command = ops("runCommand").at(-1)!.args[1] as string;
    expect(command.startsWith("setsid sh -c ")).toBe(true);
    expect(command.endsWith("& echo $!")).toBe(true);
  });

  it("a port is declared once, added to the ones the sandbox has, and its domain returned", async () => {
    fake.store.set("sbx-a", fake.sandbox("sbx-a", { routes: [{ port: 8080 }] }));
    expect(await vercel.publishPort?.(KEY, "sbx-a", 3000, 30)).toBe("https://sbx-a-3000.vercel.run");
    expect(ops("update").at(-1)).toEqual({ name: "sbx-a", ports: [8080, 3000] });
  });
});

describe("a resume of a provider that drops processes", () => {
  it("Vercel drops processes on a stop, so its resume starts the service loops again", async () => {
    expect(vercel.dropsProcesses).toBe(true);
    const run = vi.fn(async () => "");
    const resume = vi.fn(async () => undefined);
    await resumeSandbox({ ...vercel, run, resume } as unknown as SandboxDriver, KEY, "sbx-a", 30);
    expect(resume).toHaveBeenCalledWith(KEY, "sbx-a", 30);
    expect(run).toHaveBeenCalledWith(KEY, "sbx-a", REVIVE_LOOPS_SCRIPT, 30);
  });

  it("a provider that keeps its processes is only resumed", async () => {
    const run = vi.fn(async () => "");
    const resume = vi.fn(async () => undefined);
    await resumeSandbox({ ...vercel, dropsProcesses: undefined, run, resume } as unknown as SandboxDriver, KEY, "sbx-a", 30);
    expect(resume).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });
});
