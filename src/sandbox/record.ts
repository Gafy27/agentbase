// The sandbox record: what a named sandbox, or a session's machine, is made with. zod checks it. Each provider's
// sizes and timeouts are written down once, in its own folder (src/sandbox/<name>/index.ts), and read from there.

import { z } from "zod";
import { SANDBOX_LIST, SandboxProviderName, sandboxNamed } from "./index.ts";
import { runtimeConfig } from "../runtime.ts";

export { SandboxProviderName };

/** A provider a connection holds a key for: a name the registry holds (src/sandbox/index.ts). */
export const KeyedProvider = SandboxProviderName;
export type KeyedProvider = z.infer<typeof KeyedProvider>;

/** A device is a computer the owner runs the daemon on (docs/devices.md). It is a machine, not a sandbox provider: no driver, sizes or key. */
export const PROVIDERS = [...SANDBOX_LIST.map((p) => p.name), "device"] as const;
export const ProviderName = z.enum(PROVIDERS as unknown as [string, ...string[]]);
export type Provider = z.infer<typeof ProviderName>;

/** A name a person chooses: 1 to 63 lowercase letters, digits or dashes, starting with a letter. Sandboxes, connections and bots use it. */
export const Slug = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/, "must be 1 to 63 lowercase letters, digits or dashes, starting with a letter");
/** the id a user chooses for a named sandbox. It never reaches a provider or a shell. */
export const SandboxId = Slug;
/** the name of a provider connection. */
export const ConnectionName = Slug;
/** The name `provider add` uses when none is given. */
export const DEFAULT_CONNECTION = "default";

/** How long a sandbox runs with nothing attached before it pauses, when its record names none (config `sandbox.idleMinutes`). */
export const defaultIdleMinutes = (): number => runtimeConfig().sandbox.idleMinutes;
const Image = z.string().regex(/^[A-Za-z0-9._:/@-]{1,200}$/, "must be a provider snapshot or template name");

/** The fields a record may set, as written: sizes are checked per provider, the rest here. */
const Shared = { timeout_minutes: z.number().int().optional(), image: Image.nullish(), connection: ConnectionName.nullish() };

/**
 * One provider's record as written. Its sizes and timeout are checked against the provider's limits as the running config has them
 * (src/sandbox/index.ts sandboxNamed), read when a record is parsed, so a size config.json allows is allowed.
 */
function recordFor(name: string) {
  const fields = { provider: z.literal(name), ...Shared, cpu: z.number().int().nullish(), memory_gib: z.number().int().nullish() };
  return z.strictObject(fields).superRefine((v, ctx) => {
    const { sizes, timeout } = sandboxNamed(name).limits;
    if (v.timeout_minutes != null && (v.timeout_minutes < timeout.min || (timeout.max !== null && v.timeout_minutes > timeout.max))) {
      const range = timeout.max === null ? `at least ${timeout.min}` : `${timeout.min} to ${timeout.max}`;
      ctx.addIssue({ code: "custom", path: ["timeout_minutes"], message: `${name}: the timeout is ${range} minutes` });
    }
    if ("fixed" in sizes) {
      if (v.image) ctx.addIssue({ code: "custom", path: ["image"], message: `${name}: a ${name} sandbox has its computer's own image; remove image` });
      if (v.cpu != null || v.memory_gib != null) ctx.addIssue({ code: "custom", path: ["cpu"], message: `${name}: a ${name} sandbox has its computer's own size; remove cpu and memory_gib` });
      return;
    }
    if ("pairs" in sizes) {
      const allowed = sizes.pairs.map(([c, m]) => `${c} vCPU with ${m} GiB`).join("; ");
      if ((v.cpu == null) !== (v.memory_gib == null)) {
        ctx.addIssue({ code: "custom", path: [v.cpu == null ? "cpu" : "memory_gib"], message: `${name}: cpu and memory_gib must be set together; allowed sizes are ${allowed}` });
      } else if (v.cpu != null && !sizes.pairs.some(([c, m]) => c === v.cpu && m === v.memory_gib)) {
        ctx.addIssue({ code: "custom", path: ["cpu"], message: `${name}: ${v.cpu} vCPU with ${v.memory_gib} GiB is not an allowed size; allowed sizes are ${allowed}` });
      }
      return;
    }
    if (v.cpu != null && (v.cpu < sizes.cpu[0] || v.cpu > sizes.cpu[1])) {
      ctx.addIssue({ code: "custom", path: ["cpu"], message: `${name}: cpu must be ${sizes.cpu[0]} to ${sizes.cpu[1]}` });
    }
    if (v.memory_gib != null && (v.memory_gib < sizes.memory[0] || v.memory_gib > sizes.memory[1])) {
      ctx.addIssue({ code: "custom", path: ["memory_gib"], message: `${name}: memory_gib must be ${sizes.memory[0]} to ${sizes.memory[1]}` });
    }
  });
}

export interface SandboxRecord {
  provider: string;
  /** E2B and Freestyle: null means the base image's own size. */
  cpu: number | null;
  memory_gib: number | null;
  timeout_minutes: number;
  image: string | null;
  /** the provider connection (its stored key) to run on, or null for the provider's only connection. */
  connection: string | null;
}

/** One record schema per registered provider, each with its own sizes. */
const RECORDS = SANDBOX_LIST.map((p) => recordFor(p.name)) as unknown as [z.ZodObject, ...z.ZodObject[]];

/** A record as the union has parsed it: its provider, the sizes it names, and the rest. */
interface Written { provider: string; cpu?: number | null; memory_gib?: number | null; timeout_minutes?: number; image?: string | null; connection?: string | null }

/** a sandbox record, checked against its provider's limits, with the defaults filled in. Unknown fields are refused. */
export const SandboxRecordSchema = z.discriminatedUnion("provider", RECORDS).transform((raw): SandboxRecord => {
  const v = raw as unknown as Written;
  const limits = sandboxNamed(v.provider).limits;
  return {
    provider: v.provider,
    cpu: v.cpu ?? limits.defaults.cpu,
    memory_gib: v.memory_gib ?? limits.defaults.memory_gib,
    timeout_minutes: v.timeout_minutes ?? defaultIdleMinutes(),
    image: v.image ?? null,
    connection: v.connection ?? null,
  };
});

/** A sandbox's size when its record or session names none: the provider's defaults. */
export const defaultSize = (provider: string) => ({
  cpu: sandboxNamed(provider).limits.defaults.cpu,
  memory_gib: sandboxNamed(provider).limits.defaults.memory_gib,
  timeout_minutes: defaultIdleMinutes(),
});
