// The device daemon (docs/devices.md, step 3). It runs on the computer that is a device: it long-polls the service for a command,
// runs it with `sh -c`, and posts the output back. It dials out only, holds no model credential, and has no logic beyond that loop.
// Ported from an earlier build of the CLI (archived outside the repo).

import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { CliError, describeError } from "./config.ts";
import { runtimeConfig } from "../runtime.ts";

/** How long the daemon waits after a failed request before it asks again (config `timeouts.deviceRetrySeconds`). */
const retryMs = (): number => runtimeConfig().timeouts.deviceRetrySeconds * MS_PER_SECOND;
const MS_PER_SECOND = 1000;
const Job = z.object({ id: z.uuid(), command: z.string() });

/** Runs one command with `sh -c` and returns its exit code and stdout. A command killed by a signal exits 1. */
export function runShell(command: string): Promise<{ exit: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile("sh", ["-c", command], { encoding: "utf8", maxBuffer: Infinity }, (err, stdout) => {
      const exit = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ exit, stdout });
    });
  });
}

/** Serves the device until `signal` aborts. A refused token ends it; any other failure is logged and retried. */
export async function serveDevice(base: string, token: string, signal?: AbortSignal): Promise<void> {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = (path: string, body?: unknown) => fetch(`${base}${path}`, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body), signal });

  const runJob = async (job: z.infer<typeof Job>) => {
    const { exit, stdout } = await runShell(job.command);
    const res = await post("/device/result", { id: job.id, exit, stdout });
    if (!res.ok && res.status !== 404) throw new Error(`reporting a result failed: HTTP ${res.status}`);
  };

  while (!signal?.aborted) {
    try {
      const res = await post("/device/poll");
      if (res.status === 401) throw new CliError("this device's token was refused: it was removed, or the token is wrong");
      if (!res.ok) throw new Error(`polling failed: HTTP ${res.status}`);
      if (res.status === 204) continue;
      // Commands run in parallel, so one slow command does not make the others look offline.
      void runJob(Job.parse(await res.json())).catch((err) => console.error(describeError(err)));
    } catch (err) {
      if (signal?.aborted) return;
      if (err instanceof CliError) throw err;
      console.error(describeError(err));
      await sleep(retryMs(), undefined, { signal }).catch(() => {});
    }
  }
}
