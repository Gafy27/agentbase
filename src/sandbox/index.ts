// The sandbox providers. Each is a folder in the common shape (src/sandbox/sandbox.ts), listed in SANDBOX_LIST here. Adding one is
// a folder and one line here; nothing else names a provider. The server builds a driver from a key it opened for one connection, so it
// never reads a provider key from its environment.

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
import { sandboxplease } from "./sandboxplease/index.ts";
import { loadRecipe } from "./provision.ts";
import type { SandboxProvider } from "./sandbox.ts";
import { runtimeConfig } from "../runtime.ts";

export type { KeyField, Limits, Sizes, SandboxProvider } from "./sandbox.ts";
export { composeKey } from "./sandbox.ts";

export const SANDBOX_LIST: readonly SandboxProvider[] = [e2b, daytona, instabox, sandboxplease, freestyle, agent37, boxd, boat, vercel];

// One name per provider: a second one with the same name would make the lookups below ambiguous, so it fails at load.
const NAMES = SANDBOX_LIST.map((p) => p.name);
const duplicate = NAMES.find((name, i) => NAMES.indexOf(name) !== i);
if (duplicate !== undefined) throw new Error(`two sandbox providers share the name ${duplicate}`);

/** The names a record, the API and the CLI may give. */
export const SandboxProviderName = z.enum(NAMES as [string, ...string[]]);
export type SandboxProviderName = z.infer<typeof SandboxProviderName>;

/** The provider as the running config has it: `sandbox.sizes.<name>` and `sandbox.defaultSizes.<name>` replace its own when set. */
const configured = (provider: SandboxProvider): SandboxProvider => {
  const { sizes, defaultSizes } = runtimeConfig().sandbox;
  const size = sizes[provider.name];
  const defaults = defaultSizes[provider.name];
  if (!size && !defaults) return provider;
  return { ...provider, limits: { ...provider.limits, ...(size && { sizes: size }), ...(defaults && { defaults }) } };
};

/** The provider with this name, with the config's overrides. Throws when there is none. */
export const sandboxNamed = (name: string): SandboxProvider => {
  const provider = SANDBOX_LIST.find((p) => p.name === name);
  if (!provider) throw new Error(`no sandbox provider named ${name}`);
  return configured(provider);
};

/** Every provider, with the config's overrides, in registry order. */
export const configuredSandboxes = (): SandboxProvider[] => SANDBOX_LIST.map(configured);

/** The driver for one connection. `base` is the name of the recipe's image (provision.ts), which a spec with no image of its own starts from. */
export const driverFor = (provider: string, cfg: Config, apiKey: string, base: string): Driver => sandboxNamed(provider).driver(cfg, apiKey, base);

/** The sandbox adapters. The limits come from the environment, the image name from image/Dockerfile and the configured ARG values; the key comes per call. */
export function sandboxAdapters(cfg: Config): Adapters["sandbox"] {
  const recipe = loadRecipe(cfg.image.args);
  return (provider, apiKey) => shellAdapter(driverFor(provider, cfg, apiKey, recipe.image), recipe, cfg);
}

/** one cheap read-only call with the key. The provider's error, if any, is thrown as it is. */
export const checkKey = (provider: string, apiKey: string) => sandboxNamed(provider).check(apiKey);
