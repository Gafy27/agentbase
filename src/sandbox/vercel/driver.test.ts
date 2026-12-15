import assert from "node:assert/strict";
import { mock, test, type Mock } from "node:test";
import { APIError, Sandbox } from "@vercel/sandbox";
import { Config } from "../../config.ts";
import { TAG } from "../adapter.ts";
import { composeKey } from "../sandbox.ts";
import { IMAGE_TAG, vercelDriver } from "./driver.ts";
import { vercel, VERCEL_SIZES } from "./index.ts";
import { parseVercelKey, VERCEL_KEY_FIELDS } from "./key.ts";

const key = composeKey(VERCEL_KEY_FIELDS, { token: "tok", teamId: "team_1", projectId: "prj_1" });
const cfg = Config.parse({ timeouts: { sandboxPollMs: 1 } });
const missing = () => new APIError(new Response("{}", { status: 404 }));

type Fake = Sandbox & Record<"runCommand" | "snapshot" | "update" | "delete" | "stop", Mock<(...args: any[]) => any>>;

/** A sandbox as the SDK hands it back: only the members the driver reads. */
function fake(name: string, over: Partial<Record<string, unknown>> = {}): Fake {
  return {
    name,
    status: "running",
    tags: {},
    routes: [] as { port: number; url: string; subdomain: string }[],
    runCommand: mock.fn(async () => ({ exitCode: 0, stdout: async () => "out", stderr: async () => "" })),
    snapshot: mock.fn(async () => ({ snapshotId: "snap_1" })),
    update: mock.fn(async () => undefined),
    delete: mock.fn(async () => undefined),
    stop: mock.fn(async () => undefined),
    domain: (port: number) => `https://${name}-${port}.vercel.run`,
    ...over,
  } as unknown as Fake;
}

test("a Vercel key is a team, a project and a token, and one missing a part says what it should be without repeating it", () => {
  assert.deepEqual(parseVercelKey(key), { token: "tok", teamId: "team_1", projectId: "prj_1" });
  assert.throws(() => parseVercelKey("vcp_secret"), (err: Error) => /team ID, a project ID and an access token/.test(err.message) && !err.message.includes("vcp_secret"));
  assert.throws(() => composeKey(VERCEL_KEY_FIELDS, { token: "tok", teamId: " ", projectId: "p" }), /team ID/);
  assert.deepEqual(vercel.keyFields, VERCEL_KEY_FIELDS);
});

test("Vercel's sizes are 1 vCPU or an even count to 32, each with 2 GB", () => {
  assert.deepEqual(VERCEL_SIZES[0], [1, 2]);
  assert.deepEqual(VERCEL_SIZES.at(-1), [32, 64]);
  assert.ok(VERCEL_SIZES.slice(1).every(([cpu, mem]) => cpu % 2 === 0 && mem === 2 * cpu));
});

test("a machine starts from the image's snapshot as a persistent sandbox tagged with its row, and keeps only its newest save", async (t) => {
  const made = fake("sbx-1");
  t.mock.method(Sandbox, "get", async ({ name }: { name: string }) => (name === "agentbase-abc" ? fake(name, { status: "stopped", tags: { [IMAGE_TAG]: "snap_9" } }) : made));
  const create = t.mock.method(Sandbox, "create", async () => made);
  const id = await vercelDriver(cfg, key, "agentbase-abc").create({ cpu: 4, memory_gib: 8, image: null }, "row-1");
  assert.equal(id, "sbx-1");
  const params = create.mock.calls[0]!.arguments[0] as Record<string, unknown>;
  assert.deepEqual(params.source, { type: "snapshot", snapshotId: "snap_9" });
  assert.equal(params.persistent, true);
  assert.deepEqual(params.tags, { [TAG]: "row-1" });
  assert.deepEqual(params.resources, { vcpus: 4 });
  assert.equal(params.timeout, cfg.vercel.sessionMinutes * 60_000);
  assert.deepEqual(params.keepLastSnapshots, { count: 1, expiration: 0, deleteEvicted: true });
  assert.equal(params.token, "tok");
  assert.equal(params.teamId, "team_1");
  assert.equal(params.projectId, "prj_1");
});

test("an image is ready only once its builder holds the snapshot's id, and a build that fails leaves no builder", async (t) => {
  const builder = fake("agentbase-abc", { runCommand: mock.fn(async () => ({ exitCode: 2, stdout: async () => "", stderr: async () => "apt failed" })) });
  let made = false;
  t.mock.method(Sandbox, "get", async () => {
    if (!made) throw missing();
    return builder;
  });
  t.mock.method(Sandbox, "create", async () => ((made = true), builder));
  const driver = vercelDriver(cfg, key, "agentbase-abc");
  assert.equal(await driver.hasImage!("agentbase-abc"), false);
  await assert.rejects(driver.buildImage!("agentbase-abc", ["apt-get install -y jq"], () => undefined), /exit 2: apt failed/);
  assert.equal(builder.snapshot.mock.callCount(), 0);
  assert.equal(builder.delete.mock.callCount(), 1);
  assert.equal(await driver.hasImage!("agentbase-abc"), false, "a builder with no snapshot tag is no image");
});

test("a builder a failed build left behind is deleted before its name is used again", async (t) => {
  const old = fake("agentbase-abc", { status: "stopped" });
  const builder = fake("agentbase-abc");
  let made = false;
  t.mock.method(Sandbox, "get", async () => (made ? builder : old));
  t.mock.method(Sandbox, "create", async () => ((made = true), builder));
  await vercelDriver(cfg, key, "agentbase-abc").buildImage!("agentbase-abc", ["true"], () => undefined);
  assert.equal(old.delete.mock.callCount(), 1);
  assert.equal(builder.delete.mock.callCount(), 0);
});

test("a build saves the builder's snapshot, then marks the builder with its id", async (t) => {
  const builder = fake("agentbase-abc");
  let made = false;
  t.mock.method(Sandbox, "get", async () => {
    if (!made) throw missing();
    return builder;
  });
  t.mock.method(Sandbox, "create", async () => ((made = true), builder));
  const steps: string[] = [];
  await vercelDriver(cfg, key, "agentbase-abc").buildImage!("agentbase-abc", ["true"], (line) => steps.push(line));
  const run = builder.runCommand.mock.calls[0]!.arguments[0] as { sudo: boolean; cmd: string };
  assert.equal(run.sudo, true, "the recipe's system steps run as root");
  assert.deepEqual(builder.snapshot.mock.calls[0]!.arguments[0], { expiration: 0 });
  assert.deepEqual(builder.update.mock.calls[0]!.arguments[0], { tags: { [IMAGE_TAG]: "snap_1" } });
  assert.equal(builder.delete.mock.callCount(), 0);
});

test("a listing reports running and stopped sandboxes by name with their tags, and a sandbox between states with none", async (t) => {
  const page = { sandboxes: [
    { name: "a", status: "running", tags: { [TAG]: "r1" } },
    { name: "b", status: "stopped", tags: { [TAG]: "r2" } },
    { name: "c", status: "snapshotting" },
  ] };
  t.mock.method(Sandbox, "list", async () => ({ pages: async function* () { yield page; } }));
  assert.deepEqual(await vercelDriver(cfg, key, "x").list(), [
    { id: "a", tags: { [TAG]: "r1" }, state: "running" },
    { id: "b", tags: { [TAG]: "r2" }, state: "paused" },
    { id: "c", tags: {} },
  ]);
});

test("a command runs through sh, as root only for a root step, and a non-zero exit throws with its stderr", async (t) => {
  const sandbox = fake("a");
  t.mock.method(Sandbox, "get", async () => sandbox);
  const driver = vercelDriver(cfg, key, "x");
  assert.equal(await driver.exec("a", "echo hi"), "out");
  await driver.execAsRoot!("a", "id -u");
  const calls = sandbox.runCommand.mock.calls.map((c) => c.arguments[0] as { cmd: string; args: string[]; sudo: boolean; timeoutMs: number });
  assert.deepEqual(calls.map((c) => [c.cmd, c.args, c.sudo]), [["sh", ["-c", "echo hi"], false], ["sh", ["-c", "id -u"], true]]);
  assert.equal(calls[0]!.timeoutMs, cfg.timeouts.providerCallSeconds * 1000);
  sandbox.runCommand.mock.mockImplementation(async () => ({ exitCode: 1, stdout: async () => "", stderr: async () => "nope" }));
  await assert.rejects(driver.exec("a", "false"), /exit 1: nope/);
});

test("a port the sandbox has not declared is added to the ones it has, and its public address is returned", async (t) => {
  const before = fake("a", { routes: [{ port: 22, url: "u", subdomain: "s" }] });
  const after = fake("a", { routes: [{ port: 22, url: "u", subdomain: "s" }, { port: 8080, url: "u", subdomain: "s" }] });
  let calls = 0;
  t.mock.method(Sandbox, "get", async () => (calls++ === 0 ? before : after));
  const address = await vercelDriver(cfg, key, "x").publishPort!("a", 8080);
  assert.deepEqual(before.update.mock.calls[0]!.arguments[0], { ports: [22, 8080] });
  assert.equal(address.url, "https://a-8080.vercel.run");
});

test("Vercel's 404 and 410 mean the sandbox is gone; other errors do not", () => {
  const { isGone } = vercelDriver(cfg, key, "x");
  assert.ok(isGone(missing()));
  assert.ok(isGone(new APIError(new Response("{}", { status: 410 }))));
  assert.ok(!isGone(new APIError(new Response("{}", { status: 500 }))));
  assert.ok(!isGone(new Error("404")));
});

test("a stop waits for the sandbox to be stopped; a resume asks for a session and waits for it to run", async (t) => {
  const states = ["running", "stopping", "stopped"];
  const sandbox = fake("a");
  const get = t.mock.method(Sandbox, "get", async () => fake("a", { status: states.shift() ?? "stopped", stop: sandbox.stop }));
  const driver = vercelDriver(cfg, key, "x");
  await driver.suspend("a");
  assert.equal(sandbox.stop.mock.callCount(), 1);
  get.mock.mockImplementation(async (p: { resume?: boolean }) => fake("a", { status: p.resume ? "pending" : "running" }));
  await driver.resume("a");
  assert.equal((get.mock.calls.at(-2)!.arguments[0] as { resume?: boolean }).resume, true);
});
