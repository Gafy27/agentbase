import assert from "node:assert/strict";
import { test } from "node:test";
import { terminalAdeNamed, TERMINAL_ADES } from "../../src/ades/registry.ts";
import { installAde, pauseSandbox, startSandbox } from "./ops.ts";

/** A driver that records each call, so a test can see what the module asked the sandbox to do. */
function fakeDriver() {
  const calls: string[] = [];
  const driver = {
    async resume(id: string) {
      calls.push(`resume ${id}`);
    },
    async suspend(id: string) {
      calls.push(`suspend ${id}`);
    },
    async exec(id: string, command: string) {
      calls.push(`exec ${id} ${command}`);
      return "";
    },
  };
  return { driver, calls };
}

test("start resumes the sandbox", async () => {
  const { driver, calls } = fakeDriver();
  await startSandbox(driver, "sbx-1");
  assert.deepEqual(calls, ["resume sbx-1"]);
});

test("pause suspends the sandbox", async () => {
  const { driver, calls } = fakeDriver();
  await pauseSandbox(driver, "sbx-1");
  assert.deepEqual(calls, ["suspend sbx-1"]);
});

test("install runs the ADE's install command in that sandbox", async () => {
  const { driver, calls } = fakeDriver();
  await installAde(driver, "sbx-1", terminalAdeNamed("herdr"));
  assert.equal(calls.length, 1);
  assert.ok(calls[0].startsWith("exec sbx-1 "));
  assert.ok(calls[0].includes("herdr.dev/install.sh"));
});

test("an unknown ADE name lists the ones there are", () => {
  assert.throws(() => terminalAdeNamed("nope"), /herdr/);
  assert.equal(terminalAdeNamed("herdr").name, "herdr");
  assert.ok(TERMINAL_ADES.length >= 1);
});
