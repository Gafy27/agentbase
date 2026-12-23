// Automatic base-image provisioning. A provider with no Dockerfile build (InstaBox, Freestyle) gets its image from image/Dockerfile's
// RUN steps: run them in a fresh builder, check the tools, save a snapshot named after the steps. The first sandbox create on a
// connection whose account has no such snapshot builds it. This file has no SDK import; each driver supplies hasImage and
// buildImage, which keeps the logic testable with a fake.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AGENT_LIST } from "../agents/registry.ts";
import { runtimeConfig } from "../runtime.ts";
import { parseRecipe, renderDockerfile } from "./image.ts";

export * from "./image.ts";

/** The base image's Dockerfile (image/Dockerfile). The recipe is read from it, and a provider that builds Dockerfiles (E2B, Daytona) builds it as it is. */
export const DOCKERFILE = new URL("../../image/Dockerfile", import.meta.url);

/** The tools the recipe must leave on the image. They match the Dockerfile's installs and the commands a turn runs. */
export const Tool = z.enum(["node", "npm", "git", "gh", "rg", "jq", ...AGENT_LIST.map((a) => a.binary)] as [string, ...string[]]);


/** Runs the steps through `run`, then checks that the recipe left its tools on the path. Drivers call it in their builder. */
export async function runSteps(run: (command: string) => Promise<unknown>, steps: string[], log: (line: string) => void): Promise<void> {
  for (const step of steps) {
    log(`$ ${step}`);
    await run(step);
  }
  await run(`command -v ${Tool.options.join(" ")}`);
}

/** image/Dockerfile, with the configured ARG values (config.json's image.args) in place of its defaults. */
export const dockerfileText = (args: Readonly<Record<string, string>> = runtimeConfig().image.args) => renderDockerfile(readFileSync(fileURLToPath(DOCKERFILE.href), "utf8"), args);

/** The recipe of image/Dockerfile, with the configured ARG values. */
export const loadRecipe = (args: Readonly<Record<string, string>> = runtimeConfig().image.args) => parseRecipe(dockerfileText(args));
