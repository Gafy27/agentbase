// The device driver (P16.1 D4). A device is a computer whose daemon takes shell commands from the command queue. Each driver call
// writes one command and waits for its reply, so the daemon runs plain shell and has no logic of its own. Every machine lives in
// its own folder under the daemon's home, and the folder is the machine's HOME, so the harness's config stays out of the owner's.

import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { deviceName, commandReply, dropCommand, enqueue } from "../storage/devices.ts";
import type { Db } from "../storage/store.ts";
import { DeviceOfflineError } from "../worker/ports.ts";
import { Config, quote, TAG, type Driver } from "./adapter.ts";

const MachineId = z.uuid(); // a folder name in a shell command, so only a uuid
const MACHINES = `"$HOME/.agentbase/machines"`;

/**
 * `deviceId` is the connection's sealed key (P16.1 D2). Returns the driver a worker builds for that device: one command at a time
 * per call, each a row of the queue. A command that is not answered in time drops its row and throws DeviceOfflineError.
 */
export function deviceDriver(db: Db, cfg: Config, deviceId: string): Driver {
  const device = MachineId.parse(deviceId);

  const run = async (command: string): Promise<string> => {
    const id = await enqueue(db, device, command);
    const deadline = Date.now() + cfg.AGENTBASE_DEVICE_TIMEOUT_SECONDS * 1000;
    for (;;) {
      const reply = await commandReply(db, id);
      if (reply?.state === "done") {
        await dropCommand(db, id);
        if (reply.exit !== 0) throw new Error(`device command exited ${reply.exit}`);
        return reply.stdout ?? "";
      }
      if (Date.now() >= deadline) {
        await dropCommand(db, id);
        throw new DeviceOfflineError(`device ${(await deviceName(db, device)) ?? device} is offline`);
      }
      await sleep(cfg.AGENTBASE_DEVICE_POLL_MS);
    }
  };

  // Killing the machine's processes: any process whose environment names its folder as HOME. The shell running this command
  // carries that HOME too, so it skips itself.
  const killAll = (id: string) =>
    `for p in /proc/[0-9]*; do n=\${p#/proc/}; [ "$n" = "$$" ] && continue; ` +
    `grep -qzF "HOME=$HOME/.agentbase/machines/${id}" "$p/environ" 2>/dev/null && kill -9 -"$n" 2>/dev/null; done`;

  return {
    async create(_spec, tag) {
      await run(`mkdir -p ${MACHINES}/${MachineId.parse(tag)}`);
      return tag;
    },
    // Files persist on the computer, so there is nothing to pause or wake.
    async suspend() {},
    async resume() {},
    async destroy(id) {
      await run(`${killAll(MachineId.parse(id))}; rm -rf ${MACHINES}/${MachineId.parse(id)}`);
    },
    async list() {
      const names = await run(`mkdir -p ${MACHINES} && ls -1 ${MACHINES}`);
      return names.split("\n").filter(Boolean).map((id) => ({ id, tags: { [TAG]: id } }));
    },
    async exec(id, command) {
      return run(`umask 077; cd ${MACHINES}/${MachineId.parse(id)} && HOME="$PWD" sh -c ${quote(command)}`);
    },
  };
}
