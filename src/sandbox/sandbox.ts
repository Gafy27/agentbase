// The one shape every sandbox provider is written to (src/sandbox/<name>/index.ts, listed in registry.ts). The record, the adapters, the key
// check, the pairing and the local runner reach a provider only through this interface and the registry, so no other code names one.

import type { Config } from "../config.ts";
import type { Config as LocalConfig } from "../local/config.ts";
import type { Provider as LocalProvider } from "../local/provider.ts";
import type { Driver } from "./adapter.ts";

/** Which sizes a provider allows: cpu and memory set together as one of `pairs`, each within its own range, or a computer's own (`fixed`). */
export type Sizes =
  | { pairs: readonly (readonly [number, number])[] }
  | { cpu: readonly [number, number]; memory: readonly [number, number] }
  | { fixed: true };

/** The limits a provider is held to: its sizes, the size a record gets when it names none, and its timeout in minutes. */
export interface Limits {
  sizes: Sizes;
  /** Used when a record names no size. A provider that keeps the base image's own size uses null. */
  defaults: { cpu: number | null; memory_gib: number | null };
  timeout: { min: number; max: number | null };
}

/** How a sandbox keeps a service running (src/ades/core.ts): a systemd unit, or a background process a loop restarts. */
export type Supervisor = "systemd" | "process";

/** One part of a provider's key, as a form asks for it: a secret part is typed hidden. */
export interface KeyField {
  readonly name: string;
  readonly label: string;
  readonly secret: boolean;
}

/**
 * The key a provider with `keyFields` is given: its parts as one JSON object, in the fields' order. A form, the CLI and the release check
 * build it here; the provider reads it back with its own schema. A part left empty is refused here, so a half-filled form stores nothing.
 */
export function composeKey(fields: readonly KeyField[], values: Record<string, string>): string {
  const parts: Record<string, string> = {};
  for (const f of fields) {
    const value = (values[f.name] ?? "").trim();
    if (!value) throw new Error(`${f.label} is empty`);
    parts[f.name] = value;
  }
  return JSON.stringify(parts);
}

export interface SandboxProvider {
  /** The name the record, the API and the CLI use, as `e2b` or `boxd`. SANDBOX_LIST (src/sandbox/index.ts) holds every provider. */
  readonly name: string;
  /** What runs a service in the sandbox. A provider's image without systemd is `process`. */
  readonly supervisor: Supervisor;
  readonly limits: Limits;
  /** The parts of the key, when it is more than one API key (an account's ids beside its token). Absent: the key is one API key. */
  readonly keyFields?: readonly KeyField[];
  /** The driver for one call, built from the key the worker opened for it (P8.1 D5). The base is the recipe's image name (src/sandbox/provision.ts). */
  driver(cfg: Config, apiKey: string, base: string): Driver;
  /** One cheap read-only call with the key (P8.1 D4). The provider's own error, if any, is thrown as it is. */
  check(apiKey: string): Promise<unknown>;
  /**
   * The local runner's provider for this key (src/local). Its presence is what makes a provider pairable: `agentbase pair` stores a key
   * only for a provider the local runner can run a machine on. Absent when it cannot.
   */
  local?(apiKey: string, cfg: LocalConfig): LocalProvider;
}
