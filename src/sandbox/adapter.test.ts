// The shell layer against a real local shell standing in for a sandbox: start, read from an offset, alive, kill.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { Config } from "../config.ts";
import { imageName, ProviderTimeoutError, shellAdapter, sizedImage, TAG, type Driver } from "./adapter.ts";
import { memoryBuildLock, parseRecipe } from "./provision.ts";
import { SandboxGoneError } from "../ports.ts";

const run = promisify(execFile);
const MACHINE = "9b1d6c2e-3f4a-4b5c-8d6e-7f8091a2b3c4";
let execs = 0;
const local: Driver = {
  isGone: () => false,
  create: async () => "local",
  suspend: async () => {},
  resume: async () => {},
  destroy: async () => {},
  list: async () => [
    { id: "a", tags: { [TAG]: MACHINE } },
    { id: "b", tags: {} as Record<string, string> },
    { id: "c", tags: { [TAG]: "release-check" } },
  ],
  exec: async (_id, command) => { execs++; return (await run("bash", ["-c", command])).stdout; },
};
const recipe = parseRecipe("FROM x\nRUN true\n");
const sandbox = shellAdapter(local, recipe, Config.parse({}));

test("list keeps only sandboxes whose tag is a machine row id; other tags are not the service's machines", async () => {
  assert.deepEqual(await sandbox.list(), [{ id: "a", tag: MACHINE }]);
});

test("a started process is polled from an offset, and seen to exit; each poll is one provider call", async () => {
  const key = `t-${Date.now()}`;
  const { pid, logPath } = await sandbox.start("x", "echo 'it''s'; sleep 0.3; echo héllo", key);
  assert.equal(logPath, `/tmp/agentbase/${key}.log`);
  const before = execs;
  const first = await sandbox.poll("x", pid, logPath, 0);
  assert.equal(execs - before, 1, "one poll is one exec");
  assert.equal(first.alive, true);
  let last = await sandbox.poll("x", pid, logPath, 0);
  while (last.alive) { await sleep(50); last = await sandbox.poll("x", pid, logPath, 0); }
  assert.equal(last.chunk.toString(), "its\nhéllo\n", "an exit seen by a poll comes with all the output");
  assert.equal((await sandbox.poll("x", pid, logPath, 4)).chunk.toString(), "héllo\n");
});

test("kill ends the process and its children", async () => {
  const { pid } = await sandbox.start("x", "sleep 30 & wait", `k-${Date.now()}`);
  await sandbox.kill("x", pid);
  await sleep(100);
  assert.equal((await sandbox.poll("x", pid, "/tmp/agentbase/none.log", 0)).alive, false);
});

test("a key or pid that is not plain is refused before it reaches a shell", async () => {
  await assert.rejects(sandbox.start("x", "true", "a; rm -rf /"));
  await assert.rejects(sandbox.poll("x", "1; echo", "/tmp/x.log", 0));
});

test("config defaults come from the schema, and the image is the spec's own or the recipe's", () => {
  const cfg = Config.parse({});
  assert.deepEqual([cfg.timeouts.safetyNetMinutes, cfg.timeouts.imageBuildMinutes, cfg.timeouts.imageStepMinutes, cfg.timeouts.imagePollSeconds], [60, 30, 10, 15]);
  assert.equal(Config.parse({ timeouts: { imageBuildMinutes: 45 } }).timeouts.imageBuildMinutes, 45);
  assert.throws(() => Config.parse({ timeouts: { imageBuildMinutes: 0 } }));
  const spec = { provider: "e2b", cpu: null, memory_gib: null, timeout_minutes: 10, image: null } as const;
  assert.equal(imageName(spec, recipe.image), recipe.image);
  assert.equal(imageName({ ...spec, image: "mine" }, recipe.image), "mine");
  assert.equal(sandbox.imageTag, recipe.image);
});

test("a provider with no build step has no ensureImage", () => {
  assert.equal(sandbox.ensureImage, undefined);
});

test("a provider call that does not answer in time fails, so a worker is never held by it", async () => {
  const hung = shellAdapter({ ...local, resume: () => new Promise<void>(() => {}) }, recipe, Config.parse({ timeouts: { providerCallSeconds: 1 } }));
  await assert.rejects(hung.resume("x"), ProviderTimeoutError);
});

test("a sized image is named after the base and the size, only for a spec with no image of its own", () => {
  const sized = { cpu: 2, memory_gib: 4, image: null };
  assert.deepEqual(sizedImage(sized, recipe.image), { name: `${recipe.image}-2x4`, size: { cpu: 2, memory_gib: 4 } });
  assert.equal(sizedImage({ ...sized, image: "mine" }, recipe.image), null);
  assert.equal(sizedImage({ cpu: null, memory_gib: null, image: null }, recipe.image), null);
});

test("a sized provider builds its base, then the spec's sized image; a provider without sizes builds only the base", async () => {
  const builds: string[] = [];
  const builder = (sizedImages: boolean): Driver => ({
    isGone: () => false,
    create: async () => "x",
    suspend: async () => {},
    resume: async () => {},
    destroy: async () => {},
    list: async () => [],
    exec: async () => "",
    sizedImages,
    hasImage: async () => false,
    buildImage: async (name, _steps, _log, size) => {
      builds.push(size ? `${name} ${size.cpu}x${size.memory_gib}` : `${name} base`);
    },
  });
  const spec = { cpu: 2, memory_gib: 4, image: null };
  await shellAdapter(builder(true), recipe, Config.parse({})).ensureImage!(spec, memoryBuildLock(), () => {});
  assert.deepEqual(builds, [`${recipe.image} base`, `${recipe.image}-2x4 2x4`]);
  builds.length = 0;
  await shellAdapter(builder(false), recipe, Config.parse({})).ensureImage!(spec, memoryBuildLock(), () => {});
  assert.deepEqual(builds, [`${recipe.image} base`]);
});

test("a long log is read over several polls, each at most the configured chunk, and a full chunk reads as alive", async () => {
  const small = shellAdapter(local, recipe, Config.parse({ sandbox: { pollChunkBytes: 4 } }));
  const { pid, logPath } = await small.start("x", "printf abcdefghij", `c-${Date.now()}`);
  let offset = 0;
  let text = "";
  for (let alive = true; alive; ) {
    const poll = await small.poll("x", pid, logPath, offset);
    assert.ok(poll.chunk.length <= 4, "no chunk is longer than the cap");
    offset += poll.chunk.length;
    text += poll.chunk.toString();
    alive = poll.alive;
    if (alive && poll.chunk.length === 0) await sleep(20);
  }
  assert.equal(text, "abcdefghij", "a poll that sees the exit has read the rest of the log");
});

test("the provider's own not-found error becomes SandboxGoneError on every sandbox call, and a destroy of a gone sandbox succeeds", async () => {
  class NotThere extends Error {}
  const missing = async () => { throw new NotThere("404"); };
  const gone = shellAdapter(
    { ...local, isGone: (err) => err instanceof NotThere, exec: missing, execAsRoot: missing, resume: missing, suspend: missing, destroy: missing, publishPort: missing },
    recipe,
    Config.parse({}),
  );
  await assert.rejects(gone.run("x", "true"), SandboxGoneError);
  await assert.rejects(gone.runAsRoot("x", "true"), SandboxGoneError);
  await assert.rejects(gone.resume("x"), SandboxGoneError);
  await assert.rejects(gone.suspend("x"), SandboxGoneError);
  await assert.rejects(gone.publishPort!("x", 80), SandboxGoneError);
  await gone.destroy("x");
  const other = shellAdapter({ ...local, isGone: () => false, destroy: async () => { throw new Error("denied"); } }, recipe, Config.parse({}));
  await assert.rejects(other.destroy("x"), /denied/);
});

test("a root command goes through the provider's own root exec when it has one, else through the sandbox user as root or by sudo", async () => {
  const calls: string[] = [];
  const withRoot = shellAdapter({ ...local, execAsRoot: async (_id, command) => (calls.push(command), "as root") }, recipe, Config.parse({}));
  assert.equal(await withRoot.runAsRoot("x", "systemctl daemon-reload"), "as root");
  assert.deepEqual(calls, ["systemctl daemon-reload"], "the command is sent as it is, with no sudo");
  // Without one, the local shell stands in for the sandbox user. The test runs as root or not; either way the command runs as root or is refused by name.
  const out = await sandbox.runAsRoot("x", "id -u").then((o) => o.trim(), (e: Error) => e.message);
  assert.ok(out === "0" || /no passwordless sudo/.test(out), out);
});

test("a provider that drops processes on a stop has its service loops started again on resume, and one still running left alone", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "revive-"));
  const loop = (name: string) => {
    const dir = join(home, ".local/share", `${name}-agentbase`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run"), `#!/bin/sh\necho started >> "${dir}/started"\nsleep 30\n`);
    return dir;
  };
  const gone = loop("gone"); // its pid is a process that is not its loop (a sandbox that came back numbers processes afresh)
  const live = loop("live");
  const pids: number[] = [];
  try {
    writeFileSync(join(gone, "pid"), `${process.pid}\n`);
    const { stdout } = await run("sh", ["-c", `setsid sh "${live}/run" </dev/null >/dev/null 2>&1 & echo $!`]);
    pids.push(Number(stdout.trim()));
    await sleep(200);
    writeFileSync(join(live, "pid"), `${pids[0]}\n`);
    const started = readFileSync(join(live, "started"), "utf8");
    const commands: string[] = [];
    const exec = async (_id: string, command: string) => (await run("sh", ["-c", command], { env: { ...process.env, HOME: home } })).stdout;
    const adapter = shellAdapter({ ...local, dropsProcesses: true, exec: (id, c) => (commands.push(c), exec(id, c)) }, recipe, Config.parse({}));
    await adapter.resume("sbx");
    await sleep(200);
    pids.push(Number(readFileSync(join(gone, "pid"), "utf8").trim()));
    assert.notEqual(pids[1], process.pid, "the loop whose pid was not its own is started again");
    assert.equal(readFileSync(join(gone, "started"), "utf8"), "started\n");
    assert.equal(readFileSync(join(live, "started"), "utf8"), started, "the running loop is not started a second time");
    assert.equal(Number(readFileSync(join(live, "pid"), "utf8").trim()), pids[0]);
    assert.equal(commands.length, 1);
    // A provider that keeps its processes runs nothing on resume.
    const kept: string[] = [];
    await shellAdapter({ ...local, exec: async (_id, c) => (kept.push(c), "") }, recipe, Config.parse({})).resume("sbx");
    assert.deepEqual(kept, []);
    assert.ok(existsSync(join(gone, "log")));
  } finally {
    for (const pid of pids) {
      try {
        process.kill(-pid);
      } catch {
        // already gone
      }
    }
    rmSync(home, { recursive: true, force: true });
  }
});
