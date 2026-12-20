// The Jobs port on Node: setTimeout in this process (src/ports.ts Jobs). A job scheduled before a restart is gone after it, so the
// server schedules its jobs again when it starts.

import { JobName, type Jobs } from "../ports.ts";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function nodeJobs(onError: (name: string, err: unknown) => void = (name, err) => console.error(`job ${name} failed: ${message(err)}`)): Jobs {
  const handlers = new Map<string, () => void | Promise<void>>();
  const timers = new Map<string, NodeJS.Timeout>();

  const drop = (name: string) => {
    const timer = timers.get(name);
    if (timer) clearTimeout(timer);
    timers.delete(name);
  };

  const fire = (name: string) => {
    timers.delete(name);
    const handler = handlers.get(name);
    if (handler) Promise.resolve().then(handler).catch((err: unknown) => onError(name, err));
  };

  return {
    on(name, handler) {
      handlers.set(JobName.parse(name), handler);
    },
    schedule(name, at) {
      const job = JobName.parse(name);
      drop(job);
      // unref: a pending job never keeps the process alive, as the setInterval it replaces did not.
      const timer = setTimeout(() => fire(job), Math.max(0, at - Date.now()));
      timer.unref();
      timers.set(job, timer);
    },
    cancel: drop,
    stop() {
      for (const name of [...timers.keys()]) drop(name);
      handlers.clear();
    },
  };
}
