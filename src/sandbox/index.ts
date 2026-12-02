// The sandbox drivers by provider (P3.1, P8.1). Each one is built from a key the worker opened for one connection, so a
// worker never reads a provider key from its environment (P8.1 D5). Typed as a full Record, so a provider cannot ship without one.

import { Daytona } from "@daytonaio/sdk";
import { Sandbox as InstaboxSandbox } from "@insforge/instabox-sdk";
import { Sandbox as E2bSandbox } from "e2b";
import { Freestyle } from "freestyle";
import type { Provider } from "../agent-spec/index.ts";
import type { Adapters } from "../worker/ports.ts";
import { Config, shellAdapter, type Driver } from "./adapter.ts";
import { daytonaDriver } from "./daytona.ts";
import { e2bDriver } from "./e2b.ts";
import { freestyleDriver } from "./freestyle.ts";
import { instaboxDriver } from "./instabox.ts";

const DRIVERS: Record<Provider, (cfg: Config, apiKey: string) => Driver> = {
  e2b: e2bDriver,
  daytona: daytonaDriver,
  instabox: instaboxDriver,
  freestyle: freestyleDriver,
};

/** The worker's sandbox adapters. The image tag and safety net come from its environment; the key comes per call. */
export const driverFor = (provider: Provider, cfg: Config, apiKey: string): Driver => DRIVERS[provider](cfg, apiKey);

export const sandboxAdapters = (cfg: Config): Adapters["sandbox"] =>
  (provider, apiKey) => shellAdapter(driverFor(provider, cfg, apiKey), cfg.AGENTBASE_IMAGE_TAG);

/** P8.1 D4: one cheap read-only call with the key. The provider's error, if any, is thrown as it is. */
const CHECKS: Record<Provider, (apiKey: string) => Promise<unknown>> = {
  e2b: (apiKey) => E2bSandbox.list({ apiKey }).nextItems(),
  daytona: async (apiKey) => new Daytona({ apiKey }).list().next(),
  instabox: (apiKey) => InstaboxSandbox.list({ apiKey }),
  freestyle: (apiKey) => new Freestyle({ apiKey }).vms.list({ limit: 1 }),
};

export const checkKey = (provider: Provider, apiKey: string) => CHECKS[provider](apiKey);
