// Automatic base-image provisioning. A provider with no Dockerfile build (InstaBox, Freestyle) gets its image from image/Dockerfile's
// RUN steps: run them in a fresh builder, check the tools, save a snapshot named after the steps. The first sandbox create on a
// connection whose account has no such snapshot builds it. This file has no SDK import; each driver supplies hasImage and
// buildImage, which keeps the logic testable with a fake.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { AGENT_LIST } from "../agents/registry.ts";
import { runtimeConfig } from "../runtime.ts";

/** The base image's Dockerfile (image/Dockerfile). The recipe is read from it, and a provider that builds Dockerfiles (E2B, Daytona) builds it as it is. */
export const DOCKERFILE = new URL("../../image/Dockerfile", import.meta.url);
/** Characters of the recipe's hash in an image name. */
const HASH_LENGTH = 12;

/** The tools the recipe must leave on the image. They match the Dockerfile's installs and the commands a turn runs. */
export const Tool = z.enum(["node", "npm", "git", "gh", "rg", "jq", ...AGENT_LIST.map((a) => a.binary)] as [string, ...string[]]);

/** What a build runs, and the name it is saved under. The name changes when a step does, so a new Dockerfile builds a new image. */
export interface Recipe {
  image: string;
  steps: string[];
}

/** A sandbox size: vCPUs and memory in GiB. A provider whose image fixes its size (E2B's template) builds one image per size. */
export interface ImageSize {
  cpu: number;
  memory_gib: number;
}

/** What a driver supplies when its provider has no Dockerfile build. A provider without one has neither member. */
export interface ImageBuilder {
  hasImage(name: string): Promise<boolean>;
  /**
   * Runs `steps` in a fresh builder, checks the tools (runSteps), saves the snapshot `name`, and deletes the builder, saved or
   * not. If a snapshot of that name already exists when it would save, it saves nothing. `size` is given only for an image of
   * one size; a provider that does not fix sizes per image ignores it.
   */
  buildImage(name: string, steps: string[], log: (line: string) => void, size?: ImageSize): Promise<void>;
}

/** Runs the steps through `run`, then checks that the recipe left its tools on the path. Drivers call it in their builder. */
export async function runSteps(run: (command: string) => Promise<unknown>, steps: string[], log: (line: string) => void): Promise<void> {
  for (const step of steps) {
    log(`$ ${step}`);
    await run(step);
  }
  await run(`command -v ${Tool.options.join(" ")}`);
}

/** The build the caller waits on is `building` (its own) or `waiting` (another worker's). */
export const BuildState = z.enum(["waiting", "building"]);
export type BuildState = z.infer<typeof BuildState>;

/** One build of an image per connection at a time, across workers. */
export interface BuildLock {
  /** True when the caller now owns the build. False while another build holds it, unless that one began over `staleMs` ago. */
  claim(image: string, staleMs: number): Promise<boolean>;
  release(image: string): Promise<void>;
}

/**
 * A build lock for one process: the service runs in one process, so its connections' builds share this map. A claim older than
 * staleMs is taken over, the same as a build that outlived its holder.
 */
export function memoryBuildLock(now: () => number = Date.now): BuildLock {
  const since = new Map<string, number>();
  return {
    async claim(image, staleMs) {
      const started = since.get(image);
      if (started !== undefined && now() - started < staleMs) return false;
      since.set(image, now());
      return true;
    },
    async release(image) {
      since.delete(image);
    },
  };
}

export interface ProvisionOptions {
  lock: BuildLock;
  /** A build that has run this long is dead: its holder stops waiting for it, and another worker may start one. */
  timeoutMs: number;
  pollMs: number;
  log: (line: string) => void;
  /** Told once when the caller begins to wait for another worker's build, and once when it begins its own. */
  progress: (state: BuildState) => Promise<void> | void;
}

/** A provider error while looking for or building an image. It fails the turn that needed the image. */
export class ImageBuildError extends Error {
  constructor(image: string, cause: unknown) {
    super(`base image ${image}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** The image ensureImage makes: its name, and the size it is built at when the provider fixes sizes per image. */
export interface Target {
  name: string;
  size?: ImageSize;
}

/**
 * Returns once the target image exists (by default the recipe's base image). If another worker is building it, waits for that;
 * otherwise builds it here. Two builds that end up saving the same name leave one snapshot: the one that finds the name taken
 * deletes its own builder (buildImage). Each name has its own claim, so a sized image and the base never wait on each other.
 */
export async function ensureImage(provider: ImageBuilder, { image: base, steps }: Recipe, o: ProvisionOptions, target: Target = { name: base }): Promise<void> {
  const { name: image, size } = target;
  const has = () => provider.hasImage(image).catch((err: unknown) => { throw new ImageBuildError(image, err); });
  if (await has()) return;
  let waiting = false;
  while (!(await o.lock.claim(image, o.timeoutMs))) {
    if (!waiting) await o.progress("waiting");
    waiting = true;
    await sleep(o.pollMs);
    if (await has()) return; // the other build finished
  }
  try {
    if (await has()) return; // it finished between the first check and the claim
    await o.progress("building");
    const deadline = new AbortController();
    const dead = sleep(o.timeoutMs, undefined, { signal: deadline.signal }).then(() => {
      throw new Error(`still building after ${o.timeoutMs / 60_000} minutes`);
    });
    try {
      await Promise.race([provider.buildImage(image, steps, o.log, size), dead]);
    } catch (err) {
      if (!(await has())) throw new ImageBuildError(image, err); // else another worker saved the name first, and that one stands
    } finally {
      deadline.abort();
    }
  } finally {
    await o.lock.release(image);
  }
}

/**
 * The recipe in a Dockerfile: each RUN with its ARGs filled in, and the image name from their hash. FROM is skipped, because the
 * builder's own template stands in for it. Any other instruction throws, so nothing is dropped silently.
 */
export function parseRecipe(dockerfile: string): Recipe {
  const args: Record<string, string> = {};
  const raw: string[] = [];
  let joined = "";
  for (const text of dockerfile.split("\n")) {
    const line = text.trim();
    if (line === "" || line.startsWith("#")) continue; // Docker also skips these inside a continued line
    if (line.endsWith("\\")) {
      joined += `${line.slice(0, -1).trimEnd()} `;
      continue;
    }
    const instruction = joined + line;
    joined = "";
    const [keyword = ""] = instruction.split(/\s+/, 1);
    if (keyword === "FROM") continue;
    if (keyword === "ARG") {
      const match = /^ARG\s+(\w+)=(\S*)$/.exec(instruction);
      if (!match) throw new Error(`ARG needs a default value: ${instruction}`);
      args[match[1]!] = match[2]!;
    } else if (keyword === "RUN") {
      raw.push(instruction.slice("RUN".length).trim());
    } else {
      throw new Error(`the image build does not support ${keyword}; add it to parseRecipe or move it out of the image`);
    }
  }
  const steps = raw.map((run) =>
    run.replace(/\$\{(\w+)\}/g, (_, name: string) => {
      if (!(name in args)) throw new Error(`RUN uses \${${name}}, but no ARG sets it`);
      return args[name]!;
    }),
  );
  return { image: `agentbase-${createHash("sha256").update(steps.join("\n")).digest("hex").slice(0, HASH_LENGTH)}`, steps };
}

/**
 * A Dockerfile with ARG defaults replaced by `args` (config.json's image.args). An ARG the file does not declare throws, so a misspelled
 * override is not dropped silently.
 */
export function renderDockerfile(text: string, args: Readonly<Record<string, string>>): string {
  const declared = new Set([...text.matchAll(/^ARG\s+(\w+)=/gm)].map((m) => m[1]!));
  const unknown = Object.keys(args).filter((name) => !declared.has(name));
  if (unknown.length > 0) throw new Error(`image.args names ${unknown.join(", ")}, which image/Dockerfile does not declare (it has ${[...declared].join(", ")})`);
  return text.replace(/^ARG\s+(\w+)=\S*$/gm, (line, name: string) => (name in args ? `ARG ${name}=${args[name]}` : line));
}

/** image/Dockerfile, with the configured ARG values (config.json's image.args) in place of its defaults. */
export const dockerfileText = (args: Readonly<Record<string, string>> = runtimeConfig().image.args) => renderDockerfile(readFileSync(DOCKERFILE, "utf8"), args);

/** The recipe of image/Dockerfile, with the configured ARG values. */
export const loadRecipe = (args: Readonly<Record<string, string>> = runtimeConfig().image.args) => parseRecipe(dockerfileText(args));
