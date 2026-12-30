// The idle check: the server pauses a machine's sandbox once nothing has used it for the machine's idle time (`timeout_minutes`, config
// `sandbox.idleMinutes` when it names none), the same way on every provider. The providers' own timers (E2B's timeout, Daytona's auto-stop,
// boxd's auto-suspend, InstaBox's guest agent) stay as a safety net behind it; some providers have none, and on others a paired ADE's open
// connection or agentbase's own calls count as use, so without this check a sandbox could run with nothing on it for hours or for good.
//
// A machine is in use while any of these holds, and idle once none has for its idle time:
// - a turn runs on one of its sessions (the store), or the server is working on it (a session start, a pairing: `holdMachine`);
// - what the sandbox reports changes between two checks: a terminal's output (tmux's session activity), a terminal attached or detached,
//   an ADE's event counter (its idle probe's `seq`) or its busy flag;
// - a sign of work stands: a terminal is attached, an ADE's probe says busy, or its probe fails. Such a sign that stays unchanged for
//   `sandbox.busyStaleMinutes` no longer counts, so a terminal left open with nothing on it, or a run an ADE left marked active after it
//   ended, does not keep the sandbox up for good. Working agents print and log events far more often than that.
// A sandbox the provider lists as paused, or a check that cannot reach the sandbox, is left as it is. One recorded paused that the provider
// runs again (a relay resumed it) is recorded running and checked. The pause is the same one `pause`
// runs: the disk (and, on most providers, the memory) is kept, and the next session, turn or resume starts it again.

import { activityLines, ACTIVITY_MARK, readActivityVerdict, serviceSettings } from "../ades/core.ts";
import { pairAdeNamed } from "../ades/registry.ts";
import { sandboxNamed } from "../sandbox/index.ts";
import { DEFAULT_CONNECTION, ProviderName } from "../sandbox/record.ts";
import type { Jobs } from "../ports.ts";
import { pairedAdesOf, type MachineRow } from "../storage/entities.ts";
import { listAgentSessions, listMachines, runningTurnOf, setMachinePaused, setMachineRunning, type Db } from "../storage/store.ts";
import type { Config } from "../config.ts";
import { adapterOf, type SessionDeps } from "./interactive.ts";
import { isHeld, lastHeld, pauseUnlessHeld } from "./hold.ts";

export { holdMachine } from "./hold.ts";

const MS_PER_MINUTE = 60_000;
/** The job name of the repeating pass (src/ports.ts Jobs). */
const IDLE_JOB = "idle-check";

/** The tmux sessions the activity script prints after this mark: how many clients each has attached, and its last output (epoch seconds). */
const TMUX_MARK = "agentbase-tmux";

/** The command that prints what the sandbox is doing: its tmux sessions, then one line per paired ADE (src/ades/core.ts activityLines). Exits 0. */
export function activityScript(ades: string[], cfg: Config, provider: Parameters<typeof serviceSettings>[2]): string {
  return [
    `if command -v tmux >/dev/null 2>&1; then tmux list-sessions -F '${TMUX_MARK} #{session_attached} #{session_activity}' 2>/dev/null || true; fi`,
    ...ades.map((name) => {
      const def = pairAdeNamed(name);
      return activityLines(def, serviceSettings(def, cfg, provider));
    }),
    "true",
  ].join("\n");
}

/** What one check read on a sandbox. */
export interface Activity {
  /** The tmux sessions: clients attached, and the time of the last output in it. */
  terminals: { attached: number; activity: number }[];
  /** Per paired ADE: its probe's verdict, or null when the probe failed. An ADE the output does not name failed too. */
  ades: Map<string, { busy: boolean; seq: number | null } | null>;
}

export function parseActivity(out: string, ades: string[]): Activity {
  const terminals: Activity["terminals"] = [];
  const found = new Map<string, { busy: boolean; seq: number | null } | null>(ades.map((name) => [name, null]));
  for (const line of out.split("\n").map((l) => l.trim())) {
    const words = line.split(" ");
    if (words[0] === TMUX_MARK && words.length === 3) {
      const attached = Number(words[1]);
      const activity = Number(words[2]);
      if (Number.isFinite(attached) && Number.isFinite(activity)) terminals.push({ attached, activity });
    } else if (words[0] === ACTIVITY_MARK && words[1] !== undefined && found.has(words[1])) {
      found.set(words[1], readActivityVerdict(words.slice(2).join(" ")));
    }
  }
  return { terminals, ades: found };
}

/** What the check remembers of a machine between two checks: what it last read, since when that has not changed, and since when a sign of work has stood unchanged. */
export interface Seen {
  fingerprint: string;
  changedAt: number;
}

/** What a check decides: the machine is in use, or idle since a time (it is paused once that is its idle time ago). */
export type Verdict = { kind: "in-use"; seen: Seen } | { kind: "idle"; seen: Seen; since: number };

/**
 * Decides from one check, the previous one and the store's view (`working`: a turn runs, or the server holds the machine). Pure. `lastUse`
 * is when the server last finished work on it, if ever. A first check counts as a change, so a server that just started waits a full idle
 * time before it pauses anything.
 */
export function assess(activity: Activity, previous: Seen | undefined, o: { now: number; working: boolean; lastUse?: number; staleMs: number }): Verdict {
  // Sorted, so the order tmux lists its sessions in is not a change.
  const fingerprint = JSON.stringify({
    terminals: activity.terminals.map((t) => `${t.attached}@${t.activity}`).sort(),
    ades: [...activity.ades.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, v]) => [name, v === null ? "failed" : `${v.busy}@${v.seq}`]),
  });
  const changedAt = previous === undefined || previous.fingerprint !== fingerprint ? o.now : previous.changedAt;
  const seen = { fingerprint, changedAt };
  if (o.working) return { kind: "in-use", seen };
  const signOfWork = activity.terminals.some((t) => t.attached > 0) || [...activity.ades.values()].some((v) => v === null || v.busy);
  // A sign of work counts while it is fresher than the stale time; after that the machine is idle since the last change.
  if (signOfWork && o.now - changedAt < o.staleMs) return { kind: "in-use", seen };
  return { kind: "idle", seen, since: Math.max(changedAt, o.lastUse ?? 0) };
}

/** Whether a turn runs on any of the machine's sessions. */
const turnRunning = (db: Db, user: string, machine: MachineRow) => listAgentSessions(db, user, machine.id).some((s) => runningTurnOf(db, user, s.id) !== null);

export interface IdleCheck {
  /** One pass over the user's machines that have a sandbox. Never throws: a machine that cannot be checked or paused is logged and left. */
  run(now?: number): Promise<void>;
  /** Stops the repeating check. */
  stop(): void;
}

/**
 * The idle check over one user's machines. `start` repeats it every `timeouts.idleCheckSeconds`; a pass that is still going when the next
 * one is due is not overlapped. `log` gets one line per pause, and one per problem (a provider that does not list, a machine it cannot check) until that problem clears.
 */
export function idleCheck(db: Db, deps: SessionDeps, user: string, cfg: Config, log: (line: string) => void = console.log): IdleCheck & { start(jobs: Jobs): IdleCheck } {
  const seen = new Map<string, Seen>();
  /** The jobs port the pass is scheduled on while the check runs (src/ports.ts). Unset while stopped. */
  let jobs: Jobs | undefined;
  let running: Promise<void> | null = null;
  // Set by stop: a pass under way then reads and writes nothing more, since the database may be closing. A pause it already asked the
  // provider for is found by the next machine-state sync (src/session/interactive.ts syncMachineStates).
  let stopped = false;
  // The last problem logged per provider connection or machine: the same one is logged once, not every pass, and again after it clears.
  const problems = new Map<string, string>();
  const problem = (key: string, line: string) => {
    if (problems.get(key) !== line) log(line);
    problems.set(key, line);
  };

  async function check(machine: MachineRow, sandboxId: string, now: number): Promise<void> {
    const adapter = adapterOf(db, deps, user, machine);
    const ades = pairedAdesOf(machine.paired_ades);
    const working = () => isHeld(machine.id) || turnRunning(db, user, machine);
    // A machine with a turn running, or that the server is working on, is not even looked at: the check's own command would only add to
    // its work. It counts as used now, so its idle time starts once the turn or the work has ended, at the earliest.
    if (working()) {
      const last = seen.get(machine.id);
      if (last) seen.set(machine.id, { ...last, changedAt: now });
      return;
    }
    const out = await adapter.run(sandboxId, activityScript(ades, cfg, sandboxNamed(machine.provider)));
    if (stopped) return;
    const verdict = assess(parseActivity(out, ades), seen.get(machine.id), {
      now, working: working(), lastUse: lastHeld(machine.id), staleMs: cfg.sandbox.busyStaleMinutes * MS_PER_MINUTE,
    });
    seen.set(machine.id, verdict.seen);
    if (verdict.kind === "in-use") return;
    const idleMinutes = machine.timeout_minutes;
    if (now - verdict.since < idleMinutes * MS_PER_MINUTE) return;
    // Checked again as the pause starts: a session or a turn may have started while the check ran (src/session/hold.ts).
    const paused = await pauseUnlessHeld(machine.id, () => stopped || turnRunning(db, user, machine), async () => {
      await adapter.suspend(sandboxId);
      if (!stopped) {
        setMachinePaused(db, user, machine.name);
        deps.sleepRelays?.(sandboxId);
      }
    });
    seen.delete(machine.id);
    if (!paused || stopped) return;
    log(`machine ${machine.name}: paused after ${idleMinutes} idle minutes`);
  }

  async function pass(now = Date.now()): Promise<void> {
    const machines = listMachines(db, user).filter((m) => m.provider !== ProviderName.enum.device && m.provider_sandbox_id !== null);
    const live = new Set(machines.map((m) => m.id));
    for (const id of seen.keys()) if (!live.has(id)) seen.delete(id);
    const groups = new Map<string, MachineRow[]>();
    for (const m of machines) {
      const key = `${m.provider}\u0000${m.connection ?? DEFAULT_CONNECTION}`;
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
    await Promise.all([...groups].map(async ([key, group]) => {
      // The provider's own listing first: a sandbox it already paused or stopped is not woken by a check (a command wakes some).
      let listing: { id: string; state?: "running" | "paused" }[];
      try {
        listing = await adapterOf(db, deps, user, group[0]!).list();
        if (stopped) return;
        problems.delete(key);
      } catch (err) {
        problem(key, `machines on ${group[0]!.provider}: not checked for idle, the provider did not list its sandboxes: ${messageOf(err)}`);
        return;
      }
      for (const m of group) {
        if (stopped) return;
        const found = listing.find((s) => s.id === m.provider_sandbox_id);
        if (found?.state === "paused") {
          if (m.state === "running") {
            setMachinePaused(db, user, m.name);
            deps.sleepRelays?.(found.id);
          }
          seen.delete(m.id);
          continue;
        }
        if (found?.state !== "running") continue; // not listed, or between states: the next pass looks again
        // A relay resumes a sandbox without writing the store (src/ades/t3/relay): left recorded paused, it would not be paused again.
        if (m.state !== "running") setMachineRunning(db, user, m.name, found.id);
        try {
          await check(m, found.id, now);
          problems.delete(m.id);
        } catch (err) {
          problem(m.id, `machine ${m.name}: not checked for idle: ${messageOf(err)}`);
        }
      }
    }));
  }

  const self = {
    run(now?: number) {
      if (stopped) return Promise.resolve();
      if (running) return running;
      running = pass(now).catch((err) => log(`idle check failed: ${messageOf(err)}`)).finally(() => (running = null));
      return running;
    },
    stop() {
      stopped = true;
      jobs?.cancel(IDLE_JOB);
      jobs = undefined;
    },
    start(port: Jobs) {
      stopped = false;
      jobs = port;
      const every = cfg.timeouts.idleCheckSeconds * 1000;
      // The next pass is scheduled when this one ends, so passes never overlap, and a stop during a pass schedules nothing.
      port.on(IDLE_JOB, async () => {
        await self.run();
        if (!stopped && jobs === port) port.schedule(IDLE_JOB, Date.now() + every);
      });
      port.schedule(IDLE_JOB, Date.now() + every);
      return self;
    },
  };
  return self;
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
