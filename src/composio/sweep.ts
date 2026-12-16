// The tool sweep: the server's pass over the running machines that have a paired service ADE, which brings their agents' tool entry in step
// with the person's tools (src/ades/mcp.ts). It runs on a timer (config `composio.syncSweepSeconds`), and a sync is due for a machine when:
// - a change to the enabled tools was recorded for it (the /tools routes call requestToolSync), or
// - the toolkits it was last synced with are not the ones connected and enabled now (a connection made or removed in Composio), or
// - its Composio session is within `renewMarginSeconds` of its estimated end, so the credential is renewed before it lapses.
// Everything the decision needs is in the database (machine_tool_syncs and the machine's session), so a restart resumes it; nothing is kept in
// memory. A machine that is not running (paused or stopped) is not looked at. A failed sync waits `syncBackoffSeconds`, doubled per failure in a
// row up to `syncBackoffMaxSeconds`, and the failure is recorded on the machine. The sweep never throws: each failure is logged and recorded.
// A sync is the only thing here that touches a sandbox, and only when one is due: a check that found nothing due makes no call to the machine,
// so an idle machine stays idle (src/session/idle.ts).

import type { Config } from "../config.ts";
import { redact, syncMachineTools, withMachineLock } from "../ades/mcp.ts";
import { pairedAdesOf, type MachineRow } from "../storage/entities.ts";
import { enabledToolIds, ensureToolIdentity, listMachines, machineToolSession, saveToolSync, toolSyncOf, usersWithMachines, type Db } from "../storage/store.ts";
import type { ToolRouter } from "./port.ts";
import { toolkitsOf } from "./box.ts";

export interface SweepDeps {
  db: Db;
  /** The tool router, or null when this control plane has no Composio key: nothing is synced then. */
  router: ToolRouter | null;
  /** The Composio settings (config `composio`), with the sweep's own intervals. */
  composio: Config["composio"];
  /** The command runner for one machine's sandbox, as its user. Throws when the machine has no usable connection. */
  runner(user: string, machine: MachineRow): (command: string) => Promise<string>;
}

export interface ToolSweep {
  /** One pass over every user's machines now. Never throws. */
  run(now?: number): Promise<void>;
  /** Starts the timer that runs a pass every `syncSweepSeconds`. A pass still going when the next is due is not overlapped. */
  start(): ToolSweep;
  /** Stops the timer. A pass under way finishes its current machine. */
  stop(): void;
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether a machine is one a sync applies to: running, on a provider sandbox, with a service ADE paired to it. */
const syncable = (m: MachineRow) => m.state === "running" && m.provider_sandbox_id !== null && pairedAdesOf(m.paired_ades).length > 0;

/** One pass. Exposed so a test can run it at a chosen time. */
export async function sweepOnce(d: SweepDeps, now: number, log: (line: string) => void): Promise<void> {
  for (const user of usersWithMachines(d.db)) {
    try {
      await sweepUser(d, user, now, log);
    } catch (err) {
      log(`tool sync pass failed for a user: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

async function sweepUser(d: SweepDeps, user: string, now: number, log: (line: string) => void): Promise<void> {
  const machines = listMachines(d.db, user).filter(syncable);
  if (machines.length === 0 || d.router === null) return;
  const enabled = toolkitsOf(enabledToolIds(d.db, user));
  // The connected toolkits this person enables, asked once for all their machines. A failure here is recorded on each machine it affects.
  let wanted: string[];
  try {
    // Composio knows the person by their own identity, never by the agentbase user id (src/composio/box.ts).
    wanted = enabled.length === 0 ? [] : toolkitsOf(await connectedOf(d.router, ensureToolIdentity(d.db, user), enabled));
  } catch (err) {
    for (const machine of machines) if (isDue(d, user, machine, now, null)) recordFailure(d, user, machine, now, err, log);
    return;
  }
  for (const machine of machines) {
    if (!isDue(d, user, machine, now, wanted)) continue;
    await syncOne(d, user, machine, now, log);
  }
}

/** The enabled toolkits this Composio user has connected, in the order enabled. */
async function connectedOf(router: ToolRouter, composioUser: string, enabled: readonly string[]): Promise<string[]> {
  const connected = new Set(await router.connectedToolkits(composioUser));
  return enabled.filter((toolkit) => connected.has(toolkit));
}

/** Whether a sync of this machine is due now. `wanted` is null when the connected tools could not be read: then only a recorded change is due. */
function isDue(d: SweepDeps, user: string, machine: MachineRow, now: number, wanted: readonly string[] | null): boolean {
  const state = toolSyncOf(d.db, user, machine.id);
  if (state.nextAt !== null && Date.parse(state.nextAt) > now) return false;
  if (state.due) return true;
  if (wanted === null) return false;
  const session = machineToolSession(d.db, user, machine.id);
  const renewAt = session === null ? null : Date.parse(session.expires_at) - d.composio.renewMarginSeconds * 1000;
  const expired = wanted.length > 0 && renewAt !== null && renewAt <= now;
  const changed = state.synced === null ? wanted.length > 0 : !sameSet(state.synced, wanted);
  return expired || changed;
}

async function syncOne(d: SweepDeps, user: string, machine: MachineRow, now: number, log: (line: string) => void): Promise<void> {
  await withMachineLock(machine.id, async () => {
    const router = d.router;
    if (router === null) return;
    try {
      const run = d.runner(user, machine);
      const session = machineToolSession(d.db, user, machine.id);
      const result = await syncMachineTools({
        db: d.db, user, machine, run, router, settings: d.composio, fileMode: d.composio.homeFileMode, now: new Date(now),
      });
      const failed = result.outcomes.filter((o) => o.failed);
      const left = result.outcomes.filter((o) => o.reason !== null && !o.failed);
      const skipped = result.skipped.map((label) => `${label} takes no tools`);
      const note = skipped.length > 0 ? skipped.join("; ") : null;
      if (failed.length > 0) {
        recordFailure(d, user, machine, now, new Error(failed.map((o) => `${o.agent}: ${o.reason}`).join("; ")), log, session?.mcp_url);
        return;
      }
      // A conflict is left as it is and reported. It is not retried until a change or the renewal, since retrying would only find it again.
      const error = left.length > 0 ? left.map((o) => `${o.agent}: ${o.reason}`).join("; ") : null;
      saveToolSync(d.db, user, machine.id, {
        due: false, synced: [...result.toolkits], placed: result.outcomes.some((o) => o.placed), syncedAt: new Date(now).toISOString(),
        failures: 0, nextAt: null, error, note,
      });
      if (error !== null) log(`machine ${machine.name}: tool entry not changed: ${error}`);
    } catch (err) {
      recordFailure(d, user, machine, now, err, log, machineToolSession(d.db, user, machine.id)?.mcp_url);
    }
  });
}

/** Records a failed sync: the message redacted, and the next try after the backoff for this many failures in a row. */
function recordFailure(d: SweepDeps, user: string, machine: MachineRow, now: number, err: unknown, log: (line: string) => void, mcpUrl?: string): void {
  const failures = toolSyncOf(d.db, user, machine.id).failures + 1;
  const wait = Math.min(d.composio.syncBackoffSeconds * 2 ** (failures - 1), d.composio.syncBackoffMaxSeconds);
  const message = redact(err, mcpUrl ? [mcpUrl] : []);
  saveToolSync(d.db, user, machine.id, { failures, nextAt: new Date(now + wait * 1000).toISOString(), error: message });
  log(`machine ${machine.name}: tool sync failed (${failures} in a row, next try in ${wait}s): ${message}`);
}

export function toolSweep(d: SweepDeps, log: (line: string) => void = (line) => console.error(line)): ToolSweep {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | null = null;
  let stopped = false;
  const tick = () => {
    if (running !== null || stopped) return;
    running = sweepOnce(d, Date.now(), log).finally(() => {
      running = null;
    });
  };
  const sweep: ToolSweep = {
    run: (now = Date.now()) => sweepOnce(d, now, log),
    start() {
      timer = setInterval(tick, d.composio.syncSweepSeconds * 1000);
      timer.unref();
      return sweep;
    },
    stop() {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
    },
  };
  return sweep;
}
