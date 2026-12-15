// The sandbox record (P5.1 D1, P8.1 D7, P14.1 D3): what a named sandbox, or a session's machine, is made with. zod checks it. Each provider's
// sizes and timeouts are written down once, in its own folder (src/sandbox/<name>/index.ts), and read from there (P1.1 D7, Q4, P16.1 D1).

import { z } from "zod";
import { SANDBOX_LIST, SandboxProviderName, sandboxNamed, type SandboxProvider } from "./index.ts";

export { SandboxProviderName };

/** A provider a connection holds a key for: a name the registry holds (src/sandbox/index.ts). */
export const KeyedProvider = SandboxProviderName;
export type KeyedProvider = z.infer<typeof KeyedProvider>;

/** A device is a computer the owner runs the daemon on (docs/device-sandboxes.md). It is a machine, not a sandbox provider: no driver, sizes or key. */
export const PROVIDERS = [...SANDBOX_LIST.map((p) => p.name), "device"] as const;
export const ProviderName = z.enum(PROVIDERS as unknown as [string, ...string[]]);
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

/** The fields a record may set, as written: sizes are checked per provider, the rest here. */
const Shared = { timeout_minutes: z.number().int().optional(), image: Image.nullish(), connection: ConnectionName.nullish() };

/** One provider's record as written. Its sizes are checked against its own limits (src/sandbox/<name>/index.ts); the defaults are filled after the union. */
function recordFor(provider: SandboxProvider) {
  const { sizes, timeout } = provider.limits;
  const name = provider.name;
  const timeoutRange = z.number().int().min(timeout.min).max(timeout.max ?? Number.MAX_SAFE_INTEGER).optional();
  const base = { provider: z.literal(name), ...Shared, timeout_minutes: timeoutRange };
  if ("fixed" in sizes) return z.strictObject(base).superRefine((v, ctx) => {
    if (v.image) ctx.addIssue({ code: "custom", path: ["image"], message: `${name}: a ${name} sandbox has its computer's own image; remove image` });
  });
  if ("pairs" in sizes) {
    const allowed = sizes.pairs.map(([c, m]) => `${c} vCPU with ${m} GiB`).join("; ");
    return z.strictObject({ ...base, cpu: z.number().int().nullish(), memory_gib: z.number().int().nullish() }).superRefine((v, ctx) => {
      if ((v.cpu == null) !== (v.memory_gib == null)) {
        ctx.addIssue({ code: "custom", path: [v.cpu == null ? "cpu" : "memory_gib"], message: `${name}: cpu and memory_gib must be set together; allowed sizes are ${allowed}` });
      } else if (v.cpu != null && !sizes.pairs.some(([c, m]) => c === v.cpu && m === v.memory_gib)) {
        ctx.addIssue({ code: "custom", path: ["cpu"], message: `${name}: ${v.cpu} vCPU with ${v.memory_gib} GiB is not an allowed size; allowed sizes are ${allowed}` });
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
  provider: string;
  /** E2B and Freestyle: null means the base image's own size. */
  cpu: number | null;
  memory_gib: number | null;
  timeout_minutes: number;
  image: string | null;
  /** P8.1 D7: the provider connection (its stored key) to run on, or null for the provider's only connection. */
  connection: string | null;
}

/** One record schema per registered provider, each with its own sizes. */
const RECORDS = SANDBOX_LIST.map(recordFor) as unknown as [z.ZodObject, ...z.ZodObject[]];

/** A record as the union has parsed it: its provider, the sizes it names, and the rest. */
interface Written { provider: string; cpu?: number | null; memory_gib?: number | null; timeout_minutes?: number; image?: string | null; connection?: string | null }

/** P5.1 D1, D7: a sandbox record, checked against its provider's limits, with the defaults filled in. Unknown fields are refused. */
export const SandboxRecordSchema = z.discriminatedUnion("provider", RECORDS).transform((raw): SandboxRecord => {
  const v = raw as unknown as Written;
  const limits = sandboxNamed(v.provider).limits;
  return {
    provider: v.provider,
    cpu: v.cpu ?? limits.defaults.cpu,
    memory_gib: v.memory_gib ?? limits.defaults.memory_gib,
    timeout_minutes: v.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES,
    image: v.image ?? null,
    connection: v.connection ?? null,
  };
});

/** A sandbox's size when its record or session names none: the provider's defaults (P5.1 D7). */
export const defaultSize = (provider: string) => ({
  cpu: sandboxNamed(provider).limits.defaults.cpu,
  memory_gib: sandboxNamed(provider).limits.defaults.memory_gib,
  timeout_minutes: DEFAULT_TIMEOUT_MINUTES,
});
