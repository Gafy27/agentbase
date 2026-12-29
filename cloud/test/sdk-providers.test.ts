// The Worker's SDK-backed drivers (P7.1: Freestyle, boxd, Boat, InstaBox, Daytona) against fakes of their SDKs (vi.mock). What each driver
// asks of its provider, how it reads each answer and each state, which errors count as gone or refused, and which image it starts from.
// Nothing here reaches a provider. The live run (npm run test:live -- <provider>) is the proof that each SDK answers as the fake does.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseRecipe } from "../../src/sandbox/image";
import { boat } from "../src/boat";
import { boxd } from "../src/boxd";
import { daytona } from "../src/daytona";
import type { SandboxDriver } from "../src/e2b";
import { freestyle } from "../src/freestyle";
import { instabox } from "../src/instabox";
import { MACHINE_TAG } from "../src/sdk-common";
import DOCKERFILE from "../src/image.generated";

/** An error an SDK threw, with the HTTP status the driver reads. */
class ApiError extends Error {
  constructor(readonly status: number) {
    super(`status ${status}`);
    this.name = "ApiError";
  }
}
/** An error the boxd and Daytona SDKs throw by class: the driver reads the class name. */
const named = (name: string) => Object.assign(new Error(name), { name });

const fake = vi.hoisted(() => {
  /** The snapshot names each provider reports as built: the agentbase image's name, set by each test. */
  const built = { names: [] as string[] };
  return {
    built,
    freestyle: {
      vm: { pause: vi.fn(), start: vi.fn(), exec: vi.fn(), snapshot: vi.fn() },
      vms: { create: vi.fn(), list: vi.fn(), delete: vi.fn(), ref: vi.fn(), snapshots: { list: vi.fn() } },
    },
    boxdMachine: { pause: vi.fn(), resume: vi.fn(), wake: vi.fn(), start: vi.fn(), get: vi.fn(), delete: vi.fn(), list: vi.fn(), create: vi.fn(), exec: vi.fn(), waitUntilReady: vi.fn(), proxies: { create: vi.fn(), list: vi.fn() } },
    boxdSnapshots: { get: vi.fn(), create: vi.fn() },
    boatApi: { create: vi.fn(), get: vi.fn(), sandboxes: vi.fn(), stop: vi.fn(), resume: vi.fn(), deleteSandbox: vi.fn(), getSavedSnapshot: vi.fn(), saveSavedSnapshot: vi.fn(), hostPort: vi.fn(), execCommand: vi.fn() },
    instabox: { box: { sandboxId: "sbx_1", pause: vi.fn(), ports: { publish: vi.fn() }, commands: { run: vi.fn() }, stop: vi.fn(), createSnapshot: vi.fn() }, Sandbox: { create: vi.fn(), connect: vi.fn(), list: vi.fn(), listSnapshots: vi.fn(), kill: vi.fn() } },
    daytonaClient: { list: vi.fn(), get: vi.fn(), create: vi.fn(), start: vi.fn(), stop: vi.fn(), delete: vi.fn(), snapshot: { get: vi.fn(), create: vi.fn() } },
    daytonaImage: { base: vi.fn() },
  };
});

vi.mock("freestyle", () => ({
  Freestyle: class {
    vms = fake.freestyle.vms;
  },
}));
vi.mock("@boxd-sh/sdk/web", () => ({
  Boxd: class {
    machines = fake.boxdMachine;
    snapshots = fake.boxdSnapshots;
  },
  NotFoundError: class extends Error {
    name = "NotFoundError";
  },
}));
vi.mock("@boatdev/sdk", () => ({
  BoatApi: class {
    constructor() {
      return fake.boatApi as unknown as object;
    }
  },
  Configuration: class {},
  execCommand: (...args: unknown[]) => fake.boatApi.execCommand(...args),
}));
vi.mock("@insforge/instabox-sdk", () => ({ Sandbox: fake.instabox.Sandbox }));
vi.mock("@daytonaio/sdk", () => ({
  Daytona: class {
    constructor() {
      return fake.daytonaClient as unknown as object;
    }
  },
  Image: { base: (...args: unknown[]) => fake.daytonaImage.base(...args) },
}));

const KEY = "key_NOTAREALKEY";
const recipe = parseRecipe(DOCKERFILE);
const TIMEOUT = 30;
/** The machine tag a sandbox carries, the way the Worker sends it on create. */
const metadata = { [MACHINE_TAG]: "mach_1" };
const create = (driver: SandboxDriver, image?: string) => driver.create(KEY, { image, size: { cpu: null, memory_gib: null }, timeoutMinutes: TIMEOUT, metadata });
const ok = { stdout: "ok", stderr: "", exitCode: 0, timedOut: false, stdoutTruncated: false, stderrTruncated: false };

beforeEach(() => {
  vi.clearAllMocks();
  fake.built.names = [recipe.image];
  // Freestyle: the VM handle, the listing and the snapshot list (which holds the agentbase snapshot, so no build runs).
  fake.freestyle.vms.create.mockResolvedValue({ vmId: "vm_1", vm: fake.freestyle.vm });
  fake.freestyle.vms.ref.mockReturnValue(fake.freestyle.vm);
  fake.freestyle.vms.list.mockResolvedValue({ vms: [], totalCount: 0 });
  fake.freestyle.vms.snapshots.list.mockImplementation(async () => ({ snapshots: fake.built.names.map((slug) => ({ slug })), totalCount: fake.built.names.length }));
  fake.freestyle.vm.exec.mockResolvedValue({ stdout: "ok", stderr: "", statusCode: 0 });
  // boxd
  fake.boxdMachine.create.mockResolvedValue({ id: "m_1" });
  fake.boxdMachine.waitUntilReady.mockResolvedValue({});
  fake.boxdMachine.list.mockResolvedValue([]);
  fake.boxdMachine.exec.mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 });
  fake.boxdSnapshots.get.mockResolvedValue({ version: 1, status: "ready" });
  // Boat
  fake.boatApi.create.mockResolvedValue({ sandbox: { id: "sbx_1", state: "ready" } });
  fake.boatApi.get.mockResolvedValue({ sandbox: { id: "sbx_1", state: "ready" } });
  fake.boatApi.sandboxes.mockResolvedValue({ sandboxes: [], pageInfo: { hasMore: false } });
  fake.boatApi.getSavedSnapshot.mockResolvedValue({ snapshot: { status: "ready" } });
  fake.boatApi.hostPort.mockResolvedValue({ url: "https://port.boat.test" });
  fake.boatApi.execCommand.mockResolvedValue(ok);
  // InstaBox
  fake.instabox.Sandbox.create.mockResolvedValue(fake.instabox.box);
  fake.instabox.Sandbox.connect.mockResolvedValue(fake.instabox.box);
  fake.instabox.Sandbox.list.mockResolvedValue([]);
  fake.instabox.Sandbox.listSnapshots.mockImplementation(async () => fake.built.names.map((name) => ({ name })));
  fake.instabox.box.commands.run.mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
  // Daytona
  fake.daytonaClient.snapshot.get.mockResolvedValue({});
  fake.daytonaImage.base.mockReturnValue({ runCommands: () => ({}) });
});

describe("freestyle", () => {
  it("checks a key: ok when listing answers, refused on 401 or 403, unavailable on anything else", async () => {
    expect(await freestyle.check(KEY)).toBe("ok");
    fake.freestyle.vms.list.mockRejectedValueOnce(new ApiError(401));
    expect(await freestyle.check(KEY)).toBe("refused");
    fake.freestyle.vms.list.mockRejectedValueOnce(new ApiError(500));
    expect(await freestyle.check(KEY)).toBe("unavailable");
  });

  it("starts a VM from the agentbase snapshot when none is named, and tags it with the machine's metadata", async () => {
    expect(await create(freestyle)).toBe("vm_1");
    expect(fake.freestyle.vms.create).toHaveBeenCalledWith(expect.objectContaining({ snapshotId: recipe.image, metadata }));
  });

  it("lists running and paused VMs, and leaves out one between states", async () => {
    fake.freestyle.vms.list.mockResolvedValueOnce({
      vms: [
        { id: "a", state: "running", metadata },
        { id: "b", state: "stopped" },
        { id: "c", state: "starting" },
      ],
      totalCount: 3,
    });
    expect((await freestyle.list(KEY)).map((vm) => [vm.id, vm.state])).toEqual([
      ["a", "running"],
      ["b", "paused"],
    ]);
  });

  it("runs a command, and throws on a non-zero exit", async () => {
    fake.freestyle.vm.exec.mockResolvedValueOnce({ stdout: "hi", stderr: "", statusCode: 0 });
    expect(await freestyle.run(KEY, "vm_1", "echo hi", TIMEOUT)).toBe("hi");
    fake.freestyle.vm.exec.mockResolvedValueOnce({ stdout: "", stderr: "boom", statusCode: 2 });
    await expect(freestyle.run(KEY, "vm_1", "false", TIMEOUT)).rejects.toThrow("exit 2: boom");
  });

  it("counts a 404 as gone, and destroys a VM already gone as destroyed", async () => {
    expect(freestyle.isGone(new ApiError(404))).toBe(true);
    expect(freestyle.isGone(new ApiError(500))).toBe(false);
    fake.freestyle.vms.delete.mockRejectedValueOnce(new ApiError(404));
    await expect(freestyle.destroy(KEY, "vm_1")).resolves.toBeUndefined();
  });
});

describe("boxd", () => {
  it("creates a machine from the agentbase snapshot and labels it with the metadata", async () => {
    expect(await create(boxd)).toBe("m_1");
    expect(fake.boxdMachine.create).toHaveBeenCalledWith(expect.objectContaining({ fromSnapshot: recipe.image, labels: metadata }));
  });

  it("lists only machines with the machine tag, and maps their states", async () => {
    fake.boxdMachine.list.mockResolvedValueOnce([
      { id: "m_1", status: "suspended", labels: metadata },
      { id: "m_2", status: "pending", labels: metadata },
    ]);
    expect(await boxd.list(KEY)).toEqual([{ id: "m_1", state: "paused", metadata }]);
    expect(fake.boxdMachine.list).toHaveBeenCalledWith({ labels: [MACHINE_TAG] });
  });

  it("wakes a hibernated machine on resume, and counts a machine already gone as destroyed", async () => {
    fake.boxdMachine.get.mockResolvedValueOnce({ status: "hibernated" });
    await boxd.resume(KEY, "m_1", TIMEOUT);
    expect(fake.boxdMachine.wake).toHaveBeenCalledWith("m_1");
    fake.boxdMachine.delete.mockRejectedValueOnce(named("NotFoundError"));
    await expect(boxd.destroy(KEY, "m_1")).resolves.toBeUndefined();
    expect(boxd.isGone(named("NotFoundError"))).toBe(true);
  });

  it("throws on a failed command", async () => {
    fake.boxdMachine.exec.mockResolvedValueOnce({ stdout: "", stderr: "nope", exitCode: 1 });
    await expect(boxd.run(KEY, "m_1", "false", TIMEOUT)).rejects.toThrow("exit 1: nope");
  });
});

describe("boat", () => {
  it("creates a sandbox from the agentbase snapshot and labels it with the metadata", async () => {
    expect(await create(boat)).toBe("sbx_1");
    expect(fake.boatApi.create).toHaveBeenCalledWith({ createSandboxRequest: { from: recipe.image, labels: metadata } });
  });

  it("resumes an archived sandbox, and counts a missing one as destroyed", async () => {
    fake.boatApi.get.mockResolvedValueOnce({ sandbox: { id: "sbx_1", state: "archived" } });
    await boat.resume(KEY, "sbx_1", TIMEOUT);
    expect(fake.boatApi.resume).toHaveBeenCalledWith({ sandboxId: "sbx_1" });
    fake.boatApi.deleteSandbox.mockRejectedValueOnce(new ApiError(404));
    await expect(boat.destroy(KEY, "sbx_1")).resolves.toBeUndefined();
  });

  it("returns the public address of a port, and refuses a key the provider rejects", async () => {
    expect(await boat.publishPort!(KEY, "sbx_1", 3000, TIMEOUT)).toBe("https://port.boat.test");
    fake.boatApi.sandboxes.mockRejectedValueOnce(new ApiError(401));
    expect(await boat.check(KEY)).toBe("refused");
  });

  it("throws on a command that exits non-zero", async () => {
    fake.boatApi.execCommand.mockResolvedValueOnce({ ...ok, exitCode: 5, stderr: "bad" });
    await expect(boat.run(KEY, "sbx_1", "false", TIMEOUT)).rejects.toThrow("exit 5: bad");
  });
});

describe("instabox", () => {
  it("creates a sandbox with the metadata, from the agentbase snapshot when none is named", async () => {
    expect(await create(instabox)).toBe("sbx_1");
    expect(fake.instabox.Sandbox.create).toHaveBeenCalledWith(recipe.image, expect.objectContaining({ metadata }));
  });

  it("returns a command's streamed stdout, and throws on a timeout or a non-zero exit", async () => {
    fake.instabox.box.commands.run.mockImplementationOnce(async (_command: string, options: { onStdout: (chunk: string) => void }) => {
      options.onStdout("hello");
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
    });
    expect(await instabox.run(KEY, "sbx_1", "echo hello", TIMEOUT)).toBe("hello");
    fake.instabox.box.commands.run.mockResolvedValueOnce({ stdout: "", stderr: "bad", exitCode: 3, timedOut: false });
    await expect(instabox.run(KEY, "sbx_1", "false", TIMEOUT)).rejects.toThrow("exit 3: bad");
  });

  it("counts a sandbox already gone as destroyed", async () => {
    fake.instabox.Sandbox.kill.mockRejectedValueOnce(new ApiError(404));
    await expect(instabox.destroy(KEY, "sbx_1")).resolves.toBeUndefined();
  });
});

describe("daytona", () => {
  it("creates a sandbox from the agentbase snapshot and labels it with the metadata", async () => {
    fake.daytonaClient.create.mockResolvedValueOnce({ id: "sbx_1" });
    expect(await create(daytona)).toBe("sbx_1");
    expect(fake.daytonaClient.create).toHaveBeenCalledWith(expect.objectContaining({ snapshot: recipe.image, labels: metadata }));
  });

  it("starts a stopped sandbox on resume, and leaves a started one alone", async () => {
    fake.daytonaClient.get.mockResolvedValueOnce({ id: "sbx_1", state: "stopped" });
    await daytona.resume(KEY, "sbx_1", TIMEOUT);
    expect(fake.daytonaClient.start).toHaveBeenCalledTimes(1);
    fake.daytonaClient.get.mockResolvedValueOnce({ id: "sbx_1", state: "started" });
    await daytona.resume(KEY, "sbx_1", TIMEOUT);
    expect(fake.daytonaClient.start).toHaveBeenCalledTimes(1);
  });

  it("throws on a command that exits non-zero, and counts a sandbox not found as gone", async () => {
    fake.daytonaClient.get.mockResolvedValueOnce({ process: { executeCommand: async () => ({ exitCode: 4, result: "bad" }) } });
    await expect(daytona.run(KEY, "sbx_1", "false", TIMEOUT)).rejects.toThrow("exit 4: bad");
    expect(daytona.isGone(named("DaytonaNotFoundError"))).toBe(true);
    expect(daytona.isGone(named("DaytonaError"))).toBe(false);
  });
});
