// The sandbox record (P5.1 D1, P8.1 D7, P14.1 D3): what a named sandbox, or a session's machine, is made with. zod checks it, and the
// provider limits below are the one place each provider's sizes and timeouts are written down (P1.1 D7, Q4, P16.1 D1).

import { z } from "zod";

/** The sandbox providers: each has a driver, sizes, and a connection that holds its API key (P8.1). */
export const SANDBOX_PROVIDERS = ["e2b", "daytona", "instabox", "freestyle"] as const;
export const SandboxProviderName = z.enum(SANDBOX_PROVIDERS);
export type SandboxProvider = z.infer<typeof SandboxProviderName>;
/** The providers whose connection holds a provider API key (P8.1). */
export const KeyedProvider = SandboxProviderName;
export type KeyedProvider = z.infer<typeof KeyedProvider>;
/** A device is a computer the owner runs the daemon on (docs/device-sandboxes.md). It is a machine, not a sandbox provider: no driver, sizes or key. */
export const PROVIDERS = [...SANDBOX_PROVIDERS, "device"] as const;
export const ProviderName = z.enum(PROVIDERS);
export type Provider = z.infer<typeof ProviderName>;

/** A name a person chooses: 1 to 63 lowercase letters, digits or dashes, starting with a letter. Sandboxes, connections and bots use it. */
export const Slug = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "must be 1 to 63 lowercase letters, digits or dashes, starting with a letter");
/** P5.1 D1: the id a user chooses for a named sandbox. It never reaches a provider or a shell. */
export const SandboxId = Slug;
/** P8.1 D7: the name of a provider connection. */
export const ConnectionName = Slug;
/** The name `provider add` uses when none is given (P8.1 D2). */
export const DEFAULT_CONNECTION = "default";

export const DEFAULT_TIMEOUT_MINUTES = 10;
const Image = z.string().regex(/^[A-Za-z0-9._:/@-]{1,200}$/, "must be a provider snapshot or template name");

/** Which sizes a provider allows: cpu and memory set together as one of `pairs`, each within its own range, or a computer's own (`fixed`). */
type Sizes =
  | { pairs: readonly (readonly [number, number])[] }
  | { cpu: readonly [number, number]; memory: readonly [number, number] }
  | { fixed: true };

interface Limits {
  sizes: Sizes;
  /** Used when a record names no size. E2B and Freestyle keep the base image's own size (null). */
  defaults: { cpu: number | null; memory_gib: number | null };
  timeout: { min: number; max: number | null };
}

/** The limits each provider is held to. E2B fixes CPU and memory per template build (Q4). InstaBox pairs are read as a 2:1 ratio (README). */
const LIMITS: Record<SandboxProvider, Limits> = {
  e2b: { sizes: { pairs: [[2, 4], [4, 8]] }, defaults: { cpu: null, memory_gib: null }, timeout: { min: 1, max: 1440 } },
  daytona: { sizes: { cpu: [1, 4], memory: [1, 8] }, defaults: { cpu: 1, memory_gib: 1 }, timeout: { min: 1, max: null } },
  instabox: { sizes: { pairs: [[2, 4], [4, 8], [8, 16]] }, defaults: { cpu: 4, memory_gib: 8 }, timeout: { min: 5, max: 30 } },
  // Freestyle resizes a running VM to any size up to the Pro plan's per-VM maximum (32 vCPU, 64 GiB).
  freestyle: { sizes: { cpu: [1, 32], memory: [1, 64] }, defaults: { cpu: null, memory_gib: null }, timeout: { min: 1, max: null } },
};

/** The fields a record may set, as written: sizes are checked per provider, the rest here. */
const Shared = { timeout_minutes: z.number().int().optional(), image: Image.nullish(), connection: ConnectionName.nullish() };

/** One provider's record as written. Its sizes are checked against its own limits; the defaults are filled after the union. */
function recordFor(provider: SandboxProvider) {
  const { sizes, timeout } = LIMITS[provider];
  const timeoutRange = z.number().int().min(timeout.min).max(timeout.max ?? Number.MAX_SAFE_INTEGER).optional();
  const base = { provider: z.literal(provider), ...Shared, timeout_minutes: timeoutRange };
  if ("fixed" in sizes) return z.strictObject(base).superRefine((v, ctx) => {
    if (v.image) ctx.addIssue({ code: "custom", path: ["image"], message: `${provider}: a ${provider} sandbox has its computer's own image; remove image` });
  });
  if ("pairs" in sizes) {
    const allowed = sizes.pairs.map(([c, m]) => `${c} vCPU with ${m} GiB`).join("; ");
    return z.strictObject({ ...base, cpu: z.number().int().nullish(), memory_gib: z.number().int().nullish() }).superRefine((v, ctx) => {
      if ((v.cpu == null) !== (v.memory_gib == null)) {
        ctx.addIssue({ code: "custom", path: [v.cpu == null ? "cpu" : "memory_gib"], message: `${provider}: cpu and memory_gib must be set together; allowed sizes are ${allowed}` });
      } else if (v.cpu != null && !sizes.pairs.some(([c, m]) => c === v.cpu && m === v.memory_gib)) {
        ctx.addIssue({ code: "custom", path: ["cpu"], message: `${provider}: ${v.cpu} vCPU with ${v.memory_gib} GiB is not an allowed size; allowed sizes are ${allowed}` });
      }
    });
  }
  return z.strictObject({
    ...base,
    cpu: z.number().int().min(sizes.cpu[0]).max(sizes.cpu[1]).nullish(),
    memory_gib: z.number().int().min(sizes.memory[0]).max(sizes.memory[1]).nullish(),
  });
}

export interface SandboxRecord {
  provider: SandboxProvider;
  /** E2B and Freestyle: null means the base image's own size. */
  cpu: number | null;
  memory_gib: number | null;
  timeout_minutes: number;
  image: string | null;
  /** P8.1 D7: the provider connection (its stored key) to run on, or null for the provider's only connection. */
  connection: string | null;
}

/** P5.1 D1, D7: a sandbox record, checked against its provider's limits, with the defaults filled in. Unknown fields are refused. */
export const SandboxRecordSchema = z
  .discriminatedUnion("provider", [recordFor("e2b"), recordFor("daytona"), recordFor("instabox"), recordFor("freestyle")])
  .transform((v): SandboxRecord => {
    const sizes = v as { cpu?: number | null; memory_gib?: number | null };
    const limits = LIMITS[v.provider];
    return {
      provider: v.provider,
      cpu: sizes.cpu ?? limits.defaults.cpu,
      memory_gib: sizes.memory_gib ?? limits.defaults.memory_gib,
      timeout_minutes: v.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES,
      image: v.image ?? null,
      connection: v.connection ?? null,
    };
  });

/** A sandbox's size when its record or session names none: the provider's defaults (P5.1 D7). */
export const defaultSize = (provider: SandboxProvider) => ({
  cpu: LIMITS[provider].defaults.cpu,
  memory_gib: LIMITS[provider].defaults.memory_gib,
  timeout_minutes: DEFAULT_TIMEOUT_MINUTES,
});
