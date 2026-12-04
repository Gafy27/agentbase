// The sandbox drivers by provider (P3.1, P8.1). Each one is built from a key the worker opened for one connection, so a
// worker never reads a provider key from its environment (P8.1 D5). Typed as a full Record, so a provider cannot ship without one.

import { Daytona } from "@daytonaio/sdk";
import { Sandbox as InstaboxSandbox } from "@insforge/instabox-sdk";
import { Sandbox as E2bSandbox } from "e2b";
import { Freestyle } from "freestyle";
import type { KeyedProvider, Provider } from "../agent-spec/index.ts";
import type { Db } from "../storage/store.ts";
import type { Adapters } from "../worker/ports.ts";
import { Config, shellAdapter, type Driver } from "./adapter.ts";
import { daytonaDriver } from "./daytona.ts";
import { deviceDriver } from "./device.ts";
import { e2bDriver } from "./e2b.ts";
import { freestyleDriver } from "./freestyle.ts";
import { instaboxDriver } from "./instabox.ts";
import { loadRecipe } from "./provision.ts";

// A device has no SDK: its driver is the command queue (device.ts), so it is not in this table.
const DRIVERS: Record<KeyedProvider, (cfg: Config, apiKey: string, base: string) => Driver> = {
  e2b: e2bDriver,
  daytona: daytonaDriver,
  instabox: instaboxDriver,
  freestyle: freestyleDriver,
};

/** `base` is the name of the recipe's image (provision.ts), which a spec with no image of its own starts from. */
export const driverFor = (provider: KeyedProvider, cfg: Config, apiKey: string, base: string): Driver => DRIVERS[provider](cfg, apiKey, base);

/**
 * The worker's sandbox adapters. The limits come from its environment, the image name from image/Dockerfile; the key comes per call.
 * For a device the key is the device's id, and its commands go through the database (P16.1 D2).
 */
export function sandboxAdapters(cfg: Config, db: Db): Adapters["sandbox"] {
  const recipe = loadRecipe();
  return (provider, apiKey) => shellAdapter(provider === "device" ? deviceDriver(db, cfg, apiKey) : driverFor(provider, cfg, apiKey, recipe.image), recipe, cfg);
}

/** P8.1 D4: one cheap read-only call with the key. The provider's error, if any, is thrown as it is. */
const CHECKS: Record<KeyedProvider, (apiKey: string) => Promise<unknown>> = {
  e2b: (apiKey) => E2bSandbox.list({ apiKey }).nextItems(),
  daytona: async (apiKey) => new Daytona({ apiKey }).list().next(),
  instabox: (apiKey) => InstaboxSandbox.list({ apiKey }),
  freestyle: (apiKey) => new Freestyle({ apiKey }).vms.list({ limit: 1 }),
};

export const checkKey = (provider: KeyedProvider, apiKey: string) => CHECKS[provider](apiKey);
