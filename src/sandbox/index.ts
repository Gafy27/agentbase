// The sandbox providers (P3.1, P8.1). Each is a folder in the common shape (src/sandbox/sandbox.ts), listed in SANDBOX_LIST here. Adding one is
// a folder and one line here; nothing else names a provider. A worker builds a driver from a key the worker opened for one connection, so it
// never reads a provider key from its environment (P8.1 D5).

import { z } from "zod";
import type { Config } from "../config.ts";
import type { Adapters } from "../ports.ts";
import { shellAdapter, type Driver } from "./adapter.ts";
import { agent37 } from "./agent37/index.ts";
import { boat } from "./boat/index.ts";
import { vercel } from "./vercel/index.ts";
import { boxd } from "./boxd/index.ts";
import { daytona } from "./daytona/index.ts";
import { e2b } from "./e2b/index.ts";
import { freestyle } from "./freestyle/index.ts";
import { instabox } from "./instabox/index.ts";
import { loadRecipe } from "./provision.ts";
import type { SandboxProvider } from "./sandbox.ts";

export type { KeyField, Limits, Sizes, SandboxProvider } from "./sandbox.ts";
export { composeKey } from "./sandbox.ts";

export const SANDBOX_LIST: readonly SandboxProvider[] = [e2b, daytona, instabox, freestyle, agent37, boxd, boat, vercel];

// One name per provider: a second one with the same name would make the lookups below ambiguous, so it fails at load.
const NAMES = SANDBOX_LIST.map((p) => p.name);
const duplicate = NAMES.find((name, i) => NAMES.indexOf(name) !== i);
if (duplicate !== undefined) throw new Error(`two sandbox providers share the name ${duplicate}`);

/** The names a record, the API and the CLI may give. */
export const SandboxProviderName = z.enum(NAMES as [string, ...string[]]);
export type SandboxProviderName = z.infer<typeof SandboxProviderName>;
/** The names `agentbase pair` takes: the providers the local runner can run a machine on (`local`, src/sandbox/sandbox.ts). */
export const PairableName = z.enum(SANDBOX_LIST.filter((p) => p.local !== undefined).map((p) => p.name) as [string, ...string[]]);

/** The provider with this name. Throws when there is none. */
export const sandboxNamed = (name: string): SandboxProvider => {
  const provider = SANDBOX_LIST.find((p) => p.name === name);
  if (!provider) throw new Error(`no sandbox provider named ${name}`);
  return provider;
};

/** The driver for one connection. `base` is the name of the recipe's image (provision.ts), which a spec with no image of its own starts from. */
export const driverFor = (provider: string, cfg: Config, apiKey: string, base: string): Driver => sandboxNamed(provider).driver(cfg, apiKey, base);

/** The sandbox adapters. The limits come from the environment, the image name from image/Dockerfile; the key comes per call. */
export function sandboxAdapters(cfg: Config): Adapters["sandbox"] {
  const recipe = loadRecipe();
  return (provider, apiKey) => shellAdapter(driverFor(provider, cfg, apiKey, recipe.image), recipe, cfg);
}

/** P8.1 D4: one cheap read-only call with the key. The provider's error, if any, is thrown as it is. */
export const checkKey = (provider: string, apiKey: string) => sandboxNamed(provider).check(apiKey);
