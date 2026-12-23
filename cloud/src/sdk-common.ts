// What the Worker's SDK drivers share (P7.1): a deadline on a call, the HTTP status of an error the SDK threw, the background start every
// driver without a native one uses, the agentbase image build, and the tag a machine's sandboxes carry. Imports no provider SDK, so the
// test pool loads it.
import { z } from "zod";
import { ensureImage, type BuildLock, type ImageBuilder, type Recipe } from "../../src/sandbox/image.ts";
import { quote } from "../../src/sandbox/shell.ts";

/** The key a machine's sandbox carries in its metadata, so a listing can find it (machines.ts). */
export const MACHINE_TAG = "agentbase_machine";

/** The deadlines and waits, in ms. Each SDK sets none of its own (or a longer one), and a call left waiting holds the request. */
export const TIMING = {
  call: 120_000,
  poll: 1_000,
  step: 10 * 60_000,
  build: 30 * 60_000,
  buildPoll: 15_000,
  /** The idle time after which a provider's own timer pauses or stops a sandbox nobody has touched: a backstop to the Worker's own. */
  safetyNetMinutes: 60,
} as const;

/** The HTTP status of an error an SDK threw, from the fields its errors carry, or undefined when it has none. */
export function statusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const direct = "status" in err ? err.status : "statusCode" in err ? err.statusCode : undefined;
  if (typeof direct === "number") return direct;
  const response = "response" in err ? err.response : undefined;
  if (typeof response === "object" && response !== null && "status" in response && typeof response.status === "number") return response.status;
  return undefined;
}

/** Fails with a timeout error when `promise` has not settled in `ms`. The SDK's own calls may have no deadline. */
export async function within<T>(ms: number, what: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the provider did not answer ${what} in ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The command that starts `command` in the background and prints its pid. setsid makes it its own process group, so its pid is the
 * group's and a stop reaches its children. Its output is the command's own: a turn's command writes its log.
 */
export const backgroundCommand = (command: string): string => `setsid sh -c ${quote(command)} </dev/null >/dev/null 2>&1 & echo $!`;

/** The pid a backgroundCommand printed. */
export const parsePid = (out: string): number => z.coerce.number().int().positive().parse(out.trim());

/** The agentbase image's name, built with `builder` when the provider does not have it yet (src/sandbox/image.ts ensureImage). */
export async function buildAgentbaseImage(recipe: Recipe, builder: ImageBuilder, lock: BuildLock): Promise<string> {
  await ensureImage(builder, recipe, { lock, timeoutMs: TIMING.build, pollMs: TIMING.buildPoll, log: console.log, progress: () => {} });
  return recipe.image;
}
