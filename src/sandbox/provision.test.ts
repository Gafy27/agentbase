import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "../config.ts";
import { shellAdapter, type Driver } from "./adapter.ts";
import { dockerfileText, ensureImage, ImageBuildError, loadRecipe, parseRecipe, renderDockerfile, runSteps, Tool, type BuildLock, type BuildState, type ImageBuilder } from "./provision.ts";

const recipe = parseRecipe("FROM x\nRUN apt-get update\nRUN npm i -g y\n");

// A provider that records every call. `images` are the names that already exist.
function fakeProvider(o: { images?: string[]; build?: (name: string, images: Set<string>) => Promise<void> } = {}) {
  const calls: string[] = [];
  const images = new Set(o.images ?? []);
  const provider: ImageBuilder = {
    async hasImage(name) {
      calls.push(`has ${name}`);
      return images.has(name);
    },
    async buildImage(name, steps, log) {
      calls.push(`build ${name}`);
      for (const step of steps) log(`$ ${step}`);
      await (o.build ?? (async (n, all) => void all.add(n)))(name, images);
    },
  };
  return { provider, calls, images };
}

// One lock per connection, in memory. `heldBy` stands for another worker's build.
function fakeLock(heldBy = false) {
  let held = heldBy;
  const calls: string[] = [];
  const lock: BuildLock = {
    async claim(image, staleMs) {
      calls.push(`claim ${image} ${staleMs}`);
      if (held) return false;
      return (held = true);
    },
    async release(image) {
      calls.push(`release ${image}`);
      held = false;
    },
  };
  return { lock, calls, free: () => { held = false; } };
}

const options = (lock: BuildLock, over: { timeoutMs?: number } = {}) => {
  const states: BuildState[] = [];
  const lines: string[] = [];
  return { states, lines, o: { lock, timeoutMs: 1000, pollMs: 1, log: (l: string) => lines.push(l), progress: (s: BuildState) => void states.push(s), ...over } };
};

test("an existing image is used as it is: nothing is built, claimed or announced", async () => {
  const { provider, calls } = fakeProvider({ images: [recipe.image] });
  const l = fakeLock();
  const { o, states } = options(l.lock);
  await ensureImage(provider, recipe, o);
  assert.deepEqual(calls, [`has ${recipe.image}`]);
  assert.deepEqual(l.calls, []);
  assert.deepEqual(states, []);
});

test("a missing image is built once from the steps under its recipe name, announced, and the claim released", async () => {
  const { provider, calls, images } = fakeProvider();
  const l = fakeLock();
  const { o, states, lines } = options(l.lock);
  await ensureImage(provider, recipe, o);
  assert.deepEqual(calls, [`has ${recipe.image}`, `has ${recipe.image}`, `build ${recipe.image}`]);
  assert.deepEqual(l.calls, [`claim ${recipe.image} 1000`, `release ${recipe.image}`]);
  assert.deepEqual(states, ["building"]);
  assert.deepEqual(lines, ["$ apt-get update", "$ npm i -g y"]);
  assert.ok(images.has(recipe.image));
});

test("callers on one connection build once: the second waits for the first", async () => {
  const { provider, calls } = fakeProvider({ build: async (name, images) => { await new Promise((resolve) => setTimeout(resolve, 20)); images.add(name); } });
  const l = fakeLock();
  const a = options(l.lock);
  const b = options(l.lock);
  await Promise.all([ensureImage(provider, recipe, a.o), ensureImage(provider, recipe, b.o)]);
  assert.equal(calls.filter((c) => c.startsWith("build")).length, 1);
  assert.deepEqual([a.states, b.states], [["building"], ["waiting"]]);
});

test("a build another worker is running is waited for, then used, not repeated", async () => {
  const { provider, calls, images } = fakeProvider();
  const l = fakeLock(true);
  const { o, states } = options(l.lock);
  setTimeout(() => images.add(recipe.image), 10);
  await ensureImage(provider, recipe, o);
  assert.deepEqual(states, ["waiting"]);
  assert.equal(calls.some((c) => c.startsWith("build")), false);
  assert.deepEqual(l.calls.filter((c) => c.startsWith("release")), [], "the waiter never owned the claim");
});

test("when the other build fails, the waiter takes over and builds", async () => {
  const { provider, calls } = fakeProvider();
  const l = fakeLock(true);
  const { o, states } = options(l.lock);
  setTimeout(l.free, 10);
  await ensureImage(provider, recipe, o);
  assert.deepEqual(states, ["waiting", "building"]);
  assert.equal(calls.filter((c) => c.startsWith("build")).length, 1);
});

test("a build that finished between the check and the claim is not repeated", async () => {
  const { provider, calls, images } = fakeProvider();
  const l = fakeLock();
  const claim = l.lock.claim;
  l.lock.claim = async (image, staleMs) => { images.add(image); return claim(image, staleMs); };
  await ensureImage(provider, recipe, options(l.lock).o);
  assert.equal(calls.some((c) => c.startsWith("build")), false);
  assert.deepEqual(l.calls.at(-1), `release ${recipe.image}`);
});

test("a build that loses the save race to another worker still succeeds", async () => {
  const { provider } = fakeProvider({ build: async (name, images) => { images.add(name); throw new Error("a snapshot with this name already exists"); } });
  await ensureImage(provider, recipe, options(fakeLock().lock).o);
});

test("a failed build fails with the provider error and the image name, and releases the claim", async () => {
  const { provider } = fakeProvider({ build: async () => { throw new Error("step 2 exited 1"); } });
  const l = fakeLock();
  await assert.rejects(ensureImage(provider, recipe, options(l.lock).o), (err: unknown) =>
    err instanceof ImageBuildError && err.message.includes(recipe.image) && err.message.includes("step 2 exited 1"));
  assert.equal(l.calls.at(-1), `release ${recipe.image}`);
});

test("a provider error while looking for the image fails with the image name too", async () => {
  const { provider } = fakeProvider();
  const broken = { ...provider, hasImage: async () => { throw new Error("401 bad key"); } };
  await assert.rejects(ensureImage(broken, recipe, options(fakeLock().lock).o), (err: unknown) =>
    err instanceof ImageBuildError && err.message.includes(recipe.image) && err.message.includes("401 bad key"));
});

test("a build that runs past the limit fails and releases the claim, so another may start", async () => {
  const hung = fakeProvider({ build: () => new Promise(() => {}) });
  const l = fakeLock();
  await assert.rejects(ensureImage(hung.provider, recipe, options(l.lock, { timeoutMs: 20 }).o), /still building after/);
  assert.equal(l.calls.at(-1), `release ${recipe.image}`);
});

test("the name is derived from the steps: the same steps give the same name, a changed step gives another", () => {
  assert.match(recipe.image, /^agentbase-[0-9a-f]{12}$/);
  assert.equal(parseRecipe("FROM y\nRUN apt-get update\nRUN npm i -g y\n").image, recipe.image, "FROM and comments are not part of it");
  assert.notEqual(parseRecipe("FROM x\nRUN apt-get update\nRUN npm i -g z\n").image, recipe.image);
  assert.notEqual(parseRecipe("ARG V=1\nRUN echo ${V}\n").image, parseRecipe("ARG V=2\nRUN echo ${V}\n").image, "a bumped version is a new image");
});

test("a spec with its own image is never built; one that uses the base image is", async () => {
  const { provider, calls } = fakeProvider();
  const driver = { ...provider, isGone: () => false, create: async () => "x", suspend: async () => {}, resume: async () => {}, destroy: async () => {}, list: async () => [], exec: async () => "" } satisfies Driver;
  const sandbox = shellAdapter(driver, recipe, Config.parse({}));
  const l = fakeLock();
  const spec = { cpu: null, memory_gib: null, image: null };
  await sandbox.ensureImage!({ ...spec, image: "mine" }, l.lock, () => {});
  assert.deepEqual([calls, l.calls], [[], []]);
  await sandbox.ensureImage!(spec, l.lock, () => {});
  assert.ok(calls.includes(`build ${recipe.image}`));
});

test("the steps run in order, then the tools are checked; a failing step stops the rest", async () => {
  const ran: string[] = [];
  await runSteps(async (c) => { ran.push(c); }, ["a", "b"], () => {});
  assert.deepEqual(ran, ["a", "b", `command -v ${Tool.options.join(" ")}`]);
  const stopped: string[] = [];
  await assert.rejects(runSteps(async (c) => { stopped.push(c); if (c === "a") throw new Error("boom"); }, ["a", "b"], () => {}), /boom/);
  assert.deepEqual(stopped, ["a"]);
});

test("the real image recipe fills in its pinned versions and keeps every install", () => {
  const { steps, image } = loadRecipe();
  assert.equal(steps.length, 1);
  assert.match(steps[0]!, /@anthropic-ai\/claude-code@2\.1\.334/);
  assert.match(steps[0]!, /@openai\/codex@0\.173\.0/);
  assert.match(steps[0]!, /gh_2\.83\.1_linux_amd64\.deb/);
  assert.match(steps[0]!, /apt-get install -y --no-install-recommends bash coreutils/);
  assert.doesNotMatch(steps[0]!, /\$\{/, "no ARG is left unfilled");
  assert.match(image, /^agentbase-[0-9a-f]{12}$/);
});

test("continued lines join into one RUN, and comments and blank lines inside them are dropped", () => {
  const { steps } = parseRecipe(["# comment", "FROM node:22", "ARG VERSION=1.2.3", "RUN echo one \\", "", "  # a comment inside the run", "  && echo two-${VERSION}"].join("\n"));
  assert.deepEqual(steps, ["echo one && echo two-1.2.3"]);
});

test("an ARG used before its own line still applies, because RUN is read after all ARGs", () => {
  assert.deepEqual(parseRecipe("FROM x\nRUN echo ${LATER}\nARG LATER=ok\n").steps, ["echo ok"]);
});

test("an instruction the build cannot run, an ARG with no default, and a RUN using an unset ARG all throw", () => {
  assert.throws(() => parseRecipe("FROM x\nENV A=b\n"), /does not support ENV/);
  assert.throws(() => parseRecipe("FROM x\nARG NEEDED\n"), /needs a default value/);
  assert.throws(() => parseRecipe("FROM x\nRUN echo ${MISSING}\n"), /no ARG sets it/);
});

test("a sized target is built under its own name at its size, once; the base is not built", async () => {
  const { provider, calls } = fakeProvider();
  const sizes: unknown[] = [];
  const sizedProvider: ImageBuilder = {
    hasImage: provider.hasImage,
    buildImage: async (name, steps, log, size) => {
      sizes.push([name, size]);
      await provider.buildImage(name, steps, log);
    },
  };
  const target = { name: `${recipe.image}-2x4`, size: { cpu: 2, memory_gib: 4 } };
  const l = fakeLock();
  await ensureImage(sizedProvider, recipe, options(l.lock).o, target);
  assert.deepEqual(sizes, [[target.name, target.size]]);
  assert.deepEqual(calls.filter((c) => c.startsWith("build")), [`build ${target.name}`]);
  assert.deepEqual(l.calls, [`claim ${target.name} 1000`, `release ${target.name}`], "the sized name has its own claim");
});

test("a sized build another worker holds is waited for under the sized name, then used", async () => {
  const { provider, calls, images } = fakeProvider();
  const target = { name: `${recipe.image}-2x4`, size: { cpu: 2, memory_gib: 4 } };
  const l = fakeLock(true);
  const { o, states } = options(l.lock);
  setTimeout(() => images.add(target.name), 10);
  await ensureImage(provider, recipe, o, target);
  assert.deepEqual(states, ["waiting"]);
  assert.equal(calls.some((c) => c.startsWith("build")), false);
  assert.ok(l.calls.length > 0 && l.calls.every((c) => c.startsWith(`claim ${target.name} `)));
});

test("image.args replace the Dockerfile's ARG defaults, and a changed value names a new image", () => {
  const text = ["FROM x", "ARG TOOL_VERSION=1.0.0", "ARG OTHER=a", "RUN install tool@${TOOL_VERSION} ${OTHER}", ""].join("\n");
  const rendered = renderDockerfile(text, { TOOL_VERSION: "2.0.0" });
  assert.ok(rendered.includes("ARG TOOL_VERSION=2.0.0"));
  assert.ok(rendered.includes("ARG OTHER=a"));
  assert.deepEqual(parseRecipe(rendered).steps, ["install tool@2.0.0 a"]);
  assert.notEqual(parseRecipe(rendered).image, parseRecipe(text).image);
  assert.throws(() => renderDockerfile(text, { TOOL_VERSOIN: "2.0.0" }), /does not declare/);
});

test("the shipped Dockerfile's versions can be overridden from config.json", () => {
  const base = loadRecipe({});
  const bumped = loadRecipe({ CODEX_VERSION: "9.9.9" });
  assert.ok(bumped.steps.join("\n").includes("@openai/codex@9.9.9"));
  assert.notEqual(bumped.image, base.image);
  assert.ok(dockerfileText({ GH_VERSION: "3.0.0" }).includes("ARG GH_VERSION=3.0.0"));
});
