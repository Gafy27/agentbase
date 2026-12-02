import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureBaseSnapshot, readRecipe, recipeSteps, type BakeBox, type BakeProvider } from "./instabox-bake.ts";

// A provider that records every call. `snapshots` are names that already exist; `bakes` is how many bakes are in flight.
function fakeProvider(o: { snapshots?: string[]; bakes?: number; failStep?: string; saveLosesRace?: boolean; appearAfterPolls?: number } = {}) {
  const calls: string[] = [];
  const snapshots = new Set(o.snapshots ?? []);
  let bakes = o.bakes ?? 0;
  let polls = 0;
  const provider: BakeProvider = {
    async hasSnapshot(name) {
      polls++;
      if (o.appearAfterPolls !== undefined && polls > o.appearAfterPolls) snapshots.add(name);
      return snapshots.has(name);
    },
    async countBakes() {
      return bakes;
    },
    async start(template, tag) {
      calls.push(`start ${template} ${tag}`);
      const box: BakeBox = {
        id: "box-1",
        run: async (command) => {
          calls.push(`run ${command}`);
          if (o.failStep && command.includes(o.failStep)) throw new Error("step failed");
        },
        stop: async () => {
          calls.push("stop");
        },
        save: async (name) => {
          calls.push(`save ${name}`);
          snapshots.add(name);
          if (o.saveLosesRace) throw new Error("a snapshot with this name already exists");
        },
      };
      return box;
    },
    async kill(id) {
      calls.push(`kill ${id}`);
      bakes = 0;
    },
  };
  return { provider, calls, snapshots };
}

const quiet = { log: () => {}, pollMs: 1, timeoutMs: 5 };

test("an existing snapshot is used as it is: nothing is started", async () => {
  const { provider, calls } = fakeProvider({ snapshots: ["agentbase-v2"] });
  await ensureBaseSnapshot(provider, { ...quiet, tag: "v2", template: "universal", steps: ["npm i -g x"] });
  assert.deepEqual(calls, []);
});

test("a missing snapshot is built from the steps, checked, stopped, saved under its name, and its sandbox deleted", async () => {
  const { provider, calls, snapshots } = fakeProvider();
  await ensureBaseSnapshot(provider, { ...quiet, tag: "v2", template: "universal", steps: ["apt-get update", "npm i -g x"] });
  assert.deepEqual(calls, [
    "start universal v2",
    "run apt-get update",
    "run npm i -g x",
    "run command -v node npm git gh rg jq claude codex",
    "stop",
    "save agentbase-v2",
    "kill box-1",
  ]);
  assert.ok(snapshots.has("agentbase-v2"));
});

test("a bake another worker is running is waited for, not repeated", async () => {
  const { provider, calls } = fakeProvider({ bakes: 1, appearAfterPolls: 3 });
  await ensureBaseSnapshot(provider, { ...quiet, tag: "v2", template: "universal", steps: ["x"], timeoutMs: 1000 });
  assert.deepEqual(calls, []);
});

test("a bake that never finishes fails after the timeout instead of waiting forever", async () => {
  const { provider, calls } = fakeProvider({ bakes: 1 });
  await assert.rejects(ensureBaseSnapshot(provider, { ...quiet, tag: "v2", template: "universal", steps: ["x"] }), /has run for over/);
  assert.deepEqual(calls, []);
});

test("a failed step fails the build, deletes its sandbox, and saves nothing", async () => {
  const { provider, calls, snapshots } = fakeProvider({ failStep: "npm" });
  await assert.rejects(ensureBaseSnapshot(provider, { ...quiet, tag: "v2", template: "universal", steps: ["npm i -g x"] }), /step failed/);
  assert.equal(calls.includes("save agentbase-v2"), false);
  assert.ok(calls.includes("kill box-1"));
  assert.equal(snapshots.size, 0);
});

test("a build that loses the save race to another worker still succeeds, and deletes its own sandbox", async () => {
  const { provider, calls } = fakeProvider({ saveLosesRace: true });
  await ensureBaseSnapshot(provider, { ...quiet, tag: "v2", template: "universal", steps: ["x"] });
  assert.ok(calls.includes("kill box-1"));
});

test("the real image recipe fills in its pinned versions and keeps every install", async () => {
  const [run, ...rest] = await recipeSteps();
  assert.equal(rest.length, 0);
  assert.match(run!, /@anthropic-ai\/claude-code@2\.1\.334/);
  assert.match(run!, /@openai\/codex@0\.173\.0/);
  assert.match(run!, /gh_2\.83\.1_linux_amd64\.deb/);
  assert.match(run!, /apt-get install -y --no-install-recommends bash coreutils/);
  assert.doesNotMatch(run!, /\$\{/, "no ARG is left unfilled");
});

test("continued lines join into one RUN, and comments and blank lines inside them are dropped", () => {
  const { runs } = readRecipe([
    "# comment",
    "FROM node:22",
    "ARG VERSION=1.2.3",
    "RUN echo one \\",
    "",
    "  # a comment inside the run",
    "  && echo two-${VERSION}",
  ].join("\n"));
  assert.deepEqual(runs, ["echo one && echo two-1.2.3"]);
});

test("an ARG used before its own line still applies, because RUN is read after all ARGs", () => {
  assert.deepEqual(readRecipe("FROM x\nRUN echo ${LATER}\nARG LATER=ok\n").runs, ["echo ok"]);
});

test("an instruction the bake cannot run throws instead of being skipped", () => {
  assert.throws(() => readRecipe("FROM x\nENV A=b\n"), /does not support ENV/);
});

test("a RUN that uses an ARG with no value throws", () => {
  assert.throws(() => readRecipe("FROM x\nRUN echo ${MISSING}\n"), /no ARG sets it/);
});

test("an ARG without a default throws", () => {
  assert.throws(() => readRecipe("FROM x\nARG NEEDED\n"), /needs a default value/);
});
