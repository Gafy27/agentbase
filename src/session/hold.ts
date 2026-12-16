// The work the server is doing on a machine, for the idle check (src/session/idle.ts): a machine is never paused while the server works on
// it, and work that starts while the check pauses it waits for the pause to end, so it reads the machine as paused and starts it again.

/** Work running on a machine, by machine id. */
const held = new Map<string, number>();
/** When the server last finished work on a machine, by machine id: that work counts as use. */
const finished = new Map<string, number>();
/** A pause the idle check is making, by machine id. */
const pausing = new Map<string, Promise<unknown>>();

/** Marks a machine in use while `work` runs, and as used when it ends. Waits first for a pause of the machine that is under way. */
export async function holdMachine<T>(machineId: string, work: () => Promise<T>): Promise<T> {
  held.set(machineId, (held.get(machineId) ?? 0) + 1);
  try {
    await pausing.get(machineId)?.catch(() => undefined);
    return await work();
  } finally {
    const left = (held.get(machineId) ?? 1) - 1;
    if (left > 0) held.set(machineId, left);
    else held.delete(machineId);
    finished.set(machineId, Date.now());
  }
}

/** Whether the server is working on the machine now. */
export const isHeld = (machineId: string): boolean => (held.get(machineId) ?? 0) > 0;

/** When the server last finished work on the machine, if it has since it started. */
export const lastHeld = (machineId: string): number | undefined => finished.get(machineId);

/**
 * Runs `pause` for the idle check unless the machine is held or `busy()` says it is in use, both read at once with no wait between them
 * and the start of the pause, so work cannot start in between: work that starts later waits for the pause (holdMachine). True if it paused.
 */
export async function pauseUnlessHeld(machineId: string, busy: () => boolean, pause: () => Promise<void>): Promise<boolean> {
  if (isHeld(machineId) || busy() || pausing.has(machineId)) return false;
  const running = pause();
  pausing.set(machineId, running);
  try {
    await running;
    return true;
  } finally {
    pausing.delete(machineId);
  }
}
