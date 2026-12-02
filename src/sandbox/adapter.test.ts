// The shell layer against a real local shell standing in for a sandbox: start, read from an offset, alive, kill.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { Config, imageName, shellAdapter, TAG, type Driver } from "./adapter.ts";

const run = promisify(execFile);
let execs = 0;
const local: Driver = {
  create: async () => "local",
  suspend: async () => {},
  resume: async () => {},
  destroy: async () => {},
  list: async () => [{ id: "a", tags: { [TAG]: "m1" } }, { id: "b", tags: {} as Record<string, string> }],
  exec: async (_id, command) => { execs++; return (await run("bash", ["-c", command])).stdout; },
};
const sandbox = shellAdapter(local, "t1");

test("list keeps only sandboxes that carry the machine tag", async () => {
  assert.deepEqual(await sandbox.list(), [{ id: "a", tag: "m1" }]);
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

test("config needs an image tag; the image is the spec's own or the base build", () => {
  assert.throws(() => Config.parse({}));
  assert.equal(Config.parse({ AGENTBASE_IMAGE_TAG: "t1" }).AGENTBASE_SAFETY_NET_MINUTES, 60);
  const spec = { provider: "e2b", cpu: null, memory_gib: null, timeout_minutes: 10, image: null } as const;
  assert.equal(imageName(spec, "t1"), "agentbase-t1");
  assert.equal(imageName({ ...spec, image: "mine" }, "t1"), "mine");
});
