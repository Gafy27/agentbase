// `ade`: opens an ADE on one of the server's sandboxes from this terminal. It reads the machines and provider keys the server keeps.
//   node apps/ade/cli.ts ades
//   node apps/ade/cli.ts machines
//   node apps/ade/cli.ts open <machine> --ade <name>
//   node apps/ade/cli.ts down <machine>
// A machine is created in agentbase first; this module opens and pauses the sandboxes the server already has.

import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { Config } from "../../src/config.ts";
import { driverFor } from "../../src/sandbox/index.ts";
import { loadRecipe } from "../../src/sandbox/provision.ts";
import { takeLockWait } from "../../src/local/lock.ts";
import { configDir } from "../../src/local/run.ts";
import { ADES, adeNamed } from "./ades.ts";
import { listMachines, machineNamed, providerKeyOf, type MachineRef } from "./state.ts";
import { installAde, pauseSandbox, startSandbox } from "./ops.ts";
import { openTerminal } from "./terminal.ts";

const USAGE = "usage: ade ades | machines | open <machine> --ade <name> | down <machine>";

/** The sandbox driver for a machine: its provider, its key from the server, and the server's own config and base image. */
function driverOf(machine: MachineRef) {
  const cfg = Config.parse({});
  const driver = driverFor(machine.provider, cfg, providerKeyOf(machine), loadRecipe().image);
  return { driver, ttl: cfg.timeouts.sshCertificateSeconds };
}

async function run(argv: string[]): Promise<void> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { ade: { type: "string" } },
  });
  const [cmd, name] = positionals;
  switch (cmd) {
    case "ades":
      for (const ade of ADES) console.log(ade.name);
      return;
    case "machines":
      for (const m of listMachines()) console.log(`${m.name}\t${m.provider}\t${m.sandboxId}`);
      return;
    case "down": {
      if (!name) throw new Error(USAGE);
      const machine = machineNamed(name);
      const release = await takeLockWait(configDir(), name);
      try {
        await pauseSandbox(driverOf(machine).driver, machine.sandboxId);
        console.log(`${name} is paused`);
      } finally {
        await release();
      }
      return;
    }
    case "open": {
      if (!name || !values.ade) throw new Error(USAGE);
      const ade = adeNamed(values.ade);
      const machine = machineNamed(name);
      const { driver, ttl } = driverOf(machine);
      const release = await takeLockWait(configDir(), name);
      try {
        await startSandbox(driver, machine.sandboxId);
        await installAde(driver, machine.sandboxId, ade);
        await openTerminal(driver, machine.sandboxId, ade.launch, ttl);
      } finally {
        await release();
      }
      return;
    }
    default:
      throw new Error(USAGE);
  }
}

// The command runs only when this file is the entry point, so the module can be imported by tests without side effects.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}

export { run };
