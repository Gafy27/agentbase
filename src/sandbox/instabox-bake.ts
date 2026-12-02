// The InstaBox base snapshot (agentbase-<tag>). InstaBox has no Dockerfile build, so the snapshot is made from image/Dockerfile's
// RUN steps: run them in one sandbox from a base template, check the tools, stop it, and save it. The worker calls
// ensureBaseSnapshot when a session first needs a sandbox, so nobody runs a separate command. This file has no SDK import;
// instabox.ts supplies the provider calls, which keeps the logic testable with a fake.

import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const DOCKERFILE = new URL("../../image/Dockerfile", import.meta.url);
/** The tools the recipe must leave on the image. They match the Dockerfile's installs and the commands a turn runs. */
const TOOLS = ["node", "npm", "git", "gh", "rg", "jq", "claude", "codex"];
/** A bake that has run this long is treated as dead: nobody waits for it, and the provider archives it. */
export const BAKE_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 15_000;

export const snapshotName = (tag: string) => `agentbase-${tag}`;

export interface BakeBox {
  readonly id: string;
  run(command: string): Promise<void>;
  stop(): Promise<void>;
  save(name: string, description: string): Promise<void>;
}

export interface BakeProvider {
  hasSnapshot(name: string): Promise<boolean>;
  /** Bakes for `tag` that started at or after `since` (epoch ms) and have not been killed. */
  countBakes(tag: string, since: number): Promise<number>;
  start(template: string, tag: string): Promise<BakeBox>;
  kill(id: string): Promise<void>;
}

export interface BakeOptions {
  tag: string;
  template: string;
  /** The RUN steps of the recipe, in order. */
  steps: string[];
  log?: (line: string) => void;
  pollMs?: number;
  timeoutMs?: number;
}

/**
 * Returns once `agentbase-<tag>` exists. If one is already being baked (by another worker), waits for it; otherwise bakes
 * it here. Two workers that both bake end with one snapshot: the one that loses the save race deletes its own sandbox.
 */
export async function ensureBaseSnapshot(provider: BakeProvider, o: BakeOptions): Promise<void> {
  const name = snapshotName(o.tag);
  const log = o.log ?? console.log;
  const pollMs = o.pollMs ?? POLL_MS;
  const timeoutMs = o.timeoutMs ?? BAKE_TIMEOUT_MS;
  let waited = 0;
  while (!(await provider.hasSnapshot(name))) {
    if ((await provider.countBakes(o.tag, Date.now() - timeoutMs)) === 0) break;
    if (waited >= timeoutMs) throw new Error(`a bake of ${name} has run for over ${timeoutMs / 60_000} minutes; check InstaBox`);
    if (waited === 0) log(`waiting for another worker's bake of ${name}`);
    await sleep(pollMs);
    waited += pollMs;
  }
  if (await provider.hasSnapshot(name)) return;
  await bake(provider, { ...o, log }, name);
}

async function bake(provider: BakeProvider, o: BakeOptions & { log: (line: string) => void }, name: string): Promise<void> {
  const box = await provider.start(o.template, o.tag);
  try {
    for (const step of o.steps) {
      o.log(`$ ${step}`);
      await box.run(step);
    }
    await box.run(`command -v ${TOOLS.join(" ")}`);
    await box.stop(); // a stopped sandbox has no process writing to its disk while it is saved
    if (await provider.hasSnapshot(name)) return;
    try {
      await box.save(name, `agentbase base image ${o.tag}`);
    } catch (err) {
      if (!(await provider.hasSnapshot(name))) throw err; // lost the save race on the same name: the other snapshot is fine
    }
  } finally {
    await provider.kill(box.id); // saved, lost the race, or failed: this sandbox is not needed any more
  }
}

/** The RUN steps of image/Dockerfile, read from disk. */
export async function recipeSteps(): Promise<string[]> {
  return readRecipe(await readFile(fileURLToPath(DOCKERFILE), "utf8")).runs;
}

/**
 * Reads the instructions a snapshot needs from a Dockerfile: the ARG defaults and each RUN with its ARGs filled in.
 * FROM is skipped, because the base template stands in for it. Any other instruction throws, so nothing is dropped silently.
 */
export function readRecipe(dockerfile: string): { runs: string[] } {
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
      throw new Error(`the bake does not support ${keyword}; add it to readRecipe or move it out of the image`);
    }
  }
  const runs = raw.map((run) =>
    run.replace(/\$\{(\w+)\}/g, (_, name: string) => {
      if (!(name in args)) throw new Error(`RUN uses \${${name}}, but no ARG sets it`);
      return args[name]!;
    }),
  );
  return { runs };
}
