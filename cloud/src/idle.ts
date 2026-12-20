// The idle check (P4.2). The User object runs it from its alarm while any of its machines has a live sandbox, and pauses a sandbox once
// nothing has used it for the machine's idle time (timeout_minutes). The rules are the local check's (src/session/idle.ts): a machine is in
// use while a turn runs on it, while the server has done work on it, or while a sign of work stands (a tmux terminal attached, or its output
// still changing). It is idle once none of those has held for its idle time. The readings the check compares live in machine_activity, not in
// memory, so a wake from sleep compares against what the last check stored. Sleep is neither use nor idleness: a wake does not reset the clock.
// The cloud has no ADEs, so the probe reads only the sandbox's tmux sessions.
import { z } from "zod";
import { DRIVERS, nextIdleCheck, pauseSandbox, providerCall, requireKey, syncSandboxStates, type MachineRow } from "./machines";
import { loadSettings, type Settings } from "./settings";
import { log } from "./log";
import type { Env } from "./env";
import type { User } from "./user";

/** The job that runs the check. One per User object, scheduled while a machine has a live sandbox (user.ts). */
export const IDLE_JOB = "idle";

const MS_PER_MINUTE = 60_000;
/** Marks each line of the probe that is a tmux session, so no other output is read as one. */
const TMUX_MARK = "agentbase-tmux";

/** Prints one line per tmux session: clients attached, and the time of its last output (epoch seconds). A sandbox without tmux prints nothing. Exits 0. */
export const ACTIVITY_SCRIPT = [
  `if command -v tmux >/dev/null 2>&1; then tmux list-sessions -F '${TMUX_MARK} #{session_attached} #{session_activity}' 2>/dev/null || true; fi`,
  "true",
].join("\n");

/** One tmux session, as the probe reports it: clients attached, and the time of its last output (epoch seconds). */
export interface Terminal {
  attached: number;
  activity: number;
}

/** A probe line, split on spaces, as a terminal. A line that does not match is not one. */
const probeLine = z
  .tuple([z.literal(TMUX_MARK), z.coerce.number().int().nonnegative(), z.coerce.number().nonnegative()])
  .transform(([, attached, activity]): Terminal => ({ attached, activity }));

/** The terminals in a probe's output. */
export function parseTerminals(output: string): Terminal[] {
  return output.split("\n").flatMap((line) => {
    const parsed = probeLine.safeParse(line.trim().split(" "));
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * What the object stores for a machine, and what it knows of the machine's use. fingerprint and changed_at are null until a check has
 * read the sandbox. turn_ended is the last turn's end on the machine; turns_running counts the turns that run on it now.
 */
export const idleRow = z.object({
  fingerprint: z.string().nullable(),
  changed_at: z.string().nullable(),
  used_at: z.string().nullable(),
  turn_ended: z.string().nullable(),
  turns_running: z.number().int().nonnegative(),
});
export type IdleRow = z.infer<typeof idleRow>;

/** What a check read and when that reading first appeared. */
export interface Reading {
  fingerprint: string;
  changedAt: number;
}

export type Verdict = { kind: "in-use"; reading: Reading } | { kind: "idle"; reading: Reading; since: number };

/**
 * Decides from one check and the stored reading before it. Pure. working: a turn runs, so the machine is in use whatever the probe says.
 * lastUse is when the server last finished work on the machine, if ever. With no stored reading the check counts as a change, so nothing
 * is idle before a full idle time has passed; with one, an unchanged reading keeps its change time.
 */
export function assess(
  terminals: Terminal[],
  previous: Reading | undefined,
  o: { now: number; working: boolean; lastUse?: number; staleMs: number },
): Verdict {
  // Sorted, so the order tmux lists its sessions in is not a change.
  const fingerprint = JSON.stringify(terminals.map((t) => `${t.attached}@${t.activity}`).sort());
  const changedAt = previous === undefined || previous.fingerprint !== fingerprint ? o.now : previous.changedAt;
  const reading = { fingerprint, changedAt };
  if (o.working) return { kind: "in-use", reading };
  // An attached terminal counts while its output is fresher than the stale time; after that the machine is idle since the last change.
  const signOfWork = terminals.some((t) => t.attached > 0);
  if (signOfWork && o.now - changedAt < o.staleMs) return { kind: "in-use", reading };
  return { kind: "idle", reading, since: Math.max(changedAt, o.lastUse ?? 0) };
}

/**
 * One pass of the check over the object's machines. Runs from the alarm. A provider error is logged, and the machine it hit is tried on the
 * next pass; the job is kept while any machine has a live sandbox, and dropped when none has.
 */
export async function runIdlePass(user: User, env: Env, now: Date): Promise<void> {
  const owner = user.ownerId();
  if (owner === null) {
    user.endJob(IDLE_JOB);
    return;
  }
  const settings = loadSettings(env);
  try {
    const machines = user.listMachines(owner).filter(hasSandbox);
    // The provider's own listing first: a sandbox it already paused is not probed, since a probe would resume it.
    const states = await syncSandboxStates(env, user, owner, machines);
    for (const machine of machines) {
      if (states.get(machine.id) !== "running") continue;
      try {
        await checkMachine(env, user, owner, machine, now, settings);
      } catch (err) {
        log("warn", "machine not checked for idle", { machine: machine.id, error: errorName(err) });
      }
    }
  } catch (err) {
    log("warn", "idle check failed", { error: errorName(err) });
  } finally {
    user.finishIdlePass(owner, nextIdleCheck(settings, now));
  }
}

const hasSandbox = (machine: MachineRow): boolean => machine.state === "running" && machine.provider_sandbox_id !== null;

const errorName = (err: unknown): string => (err instanceof Error ? err.name : "unknown");

async function checkMachine(env: Env, user: User, owner: string, machine: MachineRow, now: Date, settings: Settings): Promise<void> {
  const before = user.idleRowOf(owner, machine.id);
  // A turn runs: the machine is in use, and its sandbox is not probed, since a probe would only add to the turn's work.
  if (before.turns_running > 0) return;

  const apiKey = await requireKey(env, user, owner, machine);
  const driver = DRIVERS[machine.provider];
  const output = await providerCall(driver, () => driver.run(apiKey, machine.provider_sandbox_id!, ACTIVITY_SCRIPT, machine.timeout_minutes));

  const previous: Reading | undefined =
    before.fingerprint === null || before.changed_at === null ? undefined : { fingerprint: before.fingerprint, changedAt: Date.parse(before.changed_at) };
  const lastUse = [before.used_at, before.turn_ended].filter((at): at is string => at !== null).map(Date.parse);
  const verdict = assess(parseTerminals(output), previous, {
    now: now.getTime(),
    working: false,
    lastUse: lastUse.length > 0 ? Math.max(...lastUse) : undefined,
    staleMs: settings.IDLE_STALE_MINUTES * MS_PER_MINUTE,
  });
  user.saveReading(owner, machine.id, verdict.reading.fingerprint, new Date(verdict.reading.changedAt).toISOString());

  if (verdict.kind === "in-use") return;
  if (now.getTime() - verdict.since < machine.timeout_minutes * MS_PER_MINUTE) return;
  // Checked again as the pause starts: a turn may have begun while the probe ran.
  if (user.idleRowOf(owner, machine.id).turns_running > 0) return;

  await pauseSandbox(env, user, owner, machine);
  log("info", "machine paused for idle", { machine: machine.id, idle_minutes: machine.timeout_minutes });
}
