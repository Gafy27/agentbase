// T3 Code's parts that run on this computer, which the Worker never loads: the version of the T3 desktop app here (its CLI, which it runs),
// and the relay that pairs the app through a local address (./relay). The definition they complete is ./index.ts.

import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "../../config.ts";
import { compareVersions, parseVersion, type ServiceAde, type ServiceAdeHost, type Version } from "../core.ts";
import { pairingCommand } from "./relay/protocol.ts";
import { RelayHub } from "./relay/index.ts";
import { t3Relay } from "./settings.ts";

const run = promisify(execFile);

export const t3Host: ServiceAdeHost = {
  desktopVersion: (settings) => desktopT3Version(settings.versionSeconds),
  relay: {
    create: (cfg: Config, key: Buffer) => new RelayHub({ dir: join(cfg.dataDir, "relay"), settings: t3Relay(cfg), callMs: cfg.timeouts.providerCallSeconds * 1000, key }),
    pairing: (svc: ServiceAde, cfg: Config) => pairingCommand(svc.pairLabel, t3Relay(cfg).pairingTtlMinutes),
  },
};

/**
 * The T3 CLI the desktop app put on this computer: `~/.t3/bin/t3`, and on Linux the newest `~/.t3/runtime/versions/<v>/t3`. Its version, or
 * null when there is none or it does not answer in time.
 */
export async function desktopT3Version(versionSeconds: number): Promise<Version | null> {
  const home = homedir();
  const candidates = [join(home, ".t3", "bin", "t3")];
  if (process.platform === "linux") candidates.push(...(await runtimeBinaries(join(home, ".t3", "runtime", "versions"))));
  for (const cli of candidates) {
    if (!(await isFile(cli))) continue;
    try {
      const { stdout } = await run(cli, ["--version"], { timeout: versionSeconds * 1000 });
      const version = parseVersion(stdout);
      if (version !== null) return version;
    } catch {
      // A CLI that fails is not the desktop app's: the next candidate is tried.
    }
  }
  return null;
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isFile(), () => false);
}

/** The runtime binaries, newest first. The directory names are the versions. */
async function runtimeBinaries(dir: string): Promise<string[]> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const versions = entries.flatMap((name) => {
    const v = parseVersion(name);
    return v === null ? [] : [{ name, v }];
  });
  versions.sort((a, b) => compareVersions(b.v, a.v));
  return versions.map((e) => join(dir, e.name, "t3"));
}
