import assert from "node:assert/strict";
import { test } from "node:test";
import type { Driver } from "./adapter.ts";
import { CHECK_TAG, checkProvider } from "./release-check.ts";

const spec = { provider: "e2b", cpu: null, memory_gib: null, timeout_minutes: 10, image: null, connection: null, id: null } as const;

// exec answers with the value of the first key its command contains (the root probe first, since its sudo fallback also names "command -v"); an Error answer fails that probe. `answers` overrides the healthy ones.
function fakeDriver(answers: Record<string, string | Error> = {}) {
  const created: string[] = [];
  const destroyed: string[] = [];
  const table: Record<string, string | Error> = { "id -u": "root\n", "command -v": "", "--version": "2.1.334", "setsid true": "ok\n", "$HOME/.claude": "", ...answers };
  const driver: Driver = {
    isGone: () => false,
    create: async (_spec, tag) => {
      created.push(tag);
      return "box-1";
    },
    suspend: async () => {},
    resume: async () => {},
    destroy: async (id) => {
      destroyed.push(id);
    },
    list: async () => [],
    exec: async (_id, command) => {
      const key = Object.keys(table).find((k) => command.includes(k));
      if (key === undefined) throw new Error(`no answer for ${command}`);
      const answer = table[key]!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { driver, created, destroyed };
}

test("a healthy sandbox passes every probe; it is created under the check's tag and destroyed", async () => {
  const { driver, created, destroyed } = fakeDriver();
  const findings = await checkProvider(driver, spec);
  assert.deepEqual(findings.map((f) => f.ok), [true, true, true, true, true]);
  assert.deepEqual(created, [CHECK_TAG]);
  assert.deepEqual(destroyed, ["box-1"]);
});

test("a missing tool and a saved sign-in each fail their probe and are named", async () => {
  const missing = await checkProvider(fakeDriver({ "command -v": "missing rg\n" }).driver, spec);
  assert.equal(missing[0]!.ok, false);
  assert.equal(missing[0]!.detail, "missing rg");

  const saved = await checkProvider(fakeDriver({ "$HOME/.claude": "saved: $HOME/.claude/.credentials.json\n" }).driver, spec);
  assert.equal(saved[4]!.ok, false);
  assert.match(saved[4]!.detail, /\.credentials\.json/);
});

test("a probe whose command fails is recorded, the others still run, and the sandbox is still destroyed", async () => {
  const { driver, destroyed } = fakeDriver({ "--version": new Error("exit 127"), "setsid true": new Error("boom") });
  const findings = await checkProvider(driver, spec);
  assert.deepEqual(findings.map((f) => f.ok), [true, false, false, true, true]);
  assert.match(findings[1]!.detail, /exit 127/);
  assert.deepEqual(destroyed, ["box-1"]);
});

test("a create that fails throws, and nothing is destroyed", async () => {
  const { driver, destroyed } = fakeDriver();
  const failing = { ...driver, create: async () => { throw new Error("quota exceeded"); } };
  await assert.rejects(checkProvider(failing, spec), /quota exceeded/);
  assert.deepEqual(destroyed, []);
});

test("root steps go through the provider's own root exec when it has one, and fail when the sandbox user cannot reach root", async () => {
  // A sandbox user with no sudo: the sudo fallback reports it, so the probe fails and says why.
  const noSudo = fakeDriver({ "id -u": new Error("agentbase: this step needs root, and the sandbox user user is not root and has no passwordless sudo") });
  const refused = await checkProvider(noSudo.driver, spec);
  assert.equal(refused[3]!.check, "root steps");
  assert.equal(refused[3]!.ok, false);
  assert.match(refused[3]!.detail, /no passwordless sudo/);
  // The same sandbox, with a provider that runs a command as root itself (Agent37, Freestyle): the probe passes, without sudo.
  const asRoot: string[] = [];
  const withRoot: Driver = { ...noSudo.driver, execAsRoot: async (_id, command) => (asRoot.push(command), "root\n") };
  const passed = await checkProvider(withRoot, spec);
  assert.equal(passed[3]!.ok, true);
  assert.deepEqual(asRoot, ['test "$(id -u)" = 0 && echo root']);
});
