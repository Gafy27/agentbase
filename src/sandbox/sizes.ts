// The sizes a sandbox provider allows, in one place: the host's providers (src/sandbox/<name>/index.ts) and the Worker's drivers
// (cloud/src/<name>.ts) both read them here, so a size is written down once. Nothing here imports an SDK.

import { BOAT_TYPES } from "./boat/sizes.ts";

/** Which sizes a provider allows: cpu and memory set together as one of `pairs`, each within its own range, or a computer's own (`fixed`). */
export type Sizes = { pairs: [number, number][] } | { cpu: [number, number]; memory: [number, number] } | { fixed: true };

/** Providers size memory in MiB or GiB; a record names GiB. */
export const MIB_PER_GIB = 1024;

/** Vercel's sizes: 1 vCPU, or an even count up to 32, each with 2 GB of memory. */
export const VERCEL_SIZES: [number, number][] = [1, ...Array.from({ length: 16 }, (_, i) => 2 * (i + 1))].map((cpu): [number, number] => [cpu, 2 * cpu]);

/** The sizes of each provider whose size a machine can choose. A provider that fixes its size (Daytona, InstaBox) is not listed. */
export const SANDBOX_SIZES = {
  e2b: { pairs: [[2, 4], [4, 8]] },
  agent37: { pairs: [[2, 4], [4, 8], [4, 16], [4, 32]] },
  vercel: { pairs: VERCEL_SIZES },
  freestyle: { cpu: [1, 32], memory: [1, 64] },
  boxd: { pairs: [[1, 4], [2, 8], [4, 16], [8, 32]] },
  boat: { pairs: BOAT_TYPES.map((t): [number, number] => [t.cpu, t.memory_gib]) },
} satisfies Record<string, Sizes>;

/** A size a machine asked for, or the one it has: null for a value the provider chooses. */
export interface SizeChoice {
  cpu: number | null;
  memory_gib: number | null;
}

/**
 * Why a size is not allowed by `sizes`, or null when it is. A pair is both values or neither; a range checks each value on its own. A
 * `fixed` provider has no choice to check, so it is the caller's to refuse (a sized request is a 400 there).
 */
export function sizeIssue(sizes: Exclude<Sizes, { fixed: true }>, { cpu, memory_gib }: SizeChoice): { path: "cpu" | "memory_gib"; message: string } | null {
  if ("pairs" in sizes) {
    const allowed = sizes.pairs.map(([c, m]) => `${c} vCPU with ${m} GiB`).join("; ");
    if ((cpu == null) !== (memory_gib == null)) {
      return { path: cpu == null ? "cpu" : "memory_gib", message: `cpu and memory_gib must be set together; allowed sizes are ${allowed}` };
    }
    if (cpu != null && !sizes.pairs.some(([c, m]) => c === cpu && m === memory_gib)) {
      return { path: "cpu", message: `${cpu} vCPU with ${memory_gib} GiB is not an allowed size; allowed sizes are ${allowed}` };
    }
    return null;
  }
  if (cpu != null && (cpu < sizes.cpu[0] || cpu > sizes.cpu[1])) {
    return { path: "cpu", message: `cpu must be ${sizes.cpu[0]} to ${sizes.cpu[1]}` };
  }
  if (memory_gib != null && (memory_gib < sizes.memory[0] || memory_gib > sizes.memory[1])) {
    return { path: "memory_gib", message: `memory_gib must be ${sizes.memory[0]} to ${sizes.memory[1]}` };
  }
  return null;
}
