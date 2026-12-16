// The sandbox steps an ADE needs: start a paused sandbox, pause it, and install an ADE in it. Each takes the sandbox driver, so the
// steps run against the same provider code the server uses, and tests pass a fake.

import type { Driver } from "../../src/sandbox/adapter.ts";
import type { TerminalAdeDef } from "../../src/ades/terminal.ts";

/** Starts the sandbox again when it is paused. */
export async function startSandbox(driver: Pick<Driver, "resume">, sandboxId: string): Promise<void> {
  await driver.resume(sandboxId);
}

/** Pauses the sandbox. Its disk and processes are kept. */
export async function pauseSandbox(driver: Pick<Driver, "suspend">, sandboxId: string): Promise<void> {
  await driver.suspend(sandboxId);
}

/** Runs the ADE's install command in the sandbox. It runs on every open, so it does nothing when the ADE is already there. */
export async function installAde(driver: Pick<Driver, "exec">, sandboxId: string, ade: TerminalAdeDef): Promise<void> {
  await driver.exec(sandboxId, ade.install);
}
