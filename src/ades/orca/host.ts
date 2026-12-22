// Orca's parts that run on this computer, which the Worker never loads: the version of the Orca desktop app here (its bundle or its CLI).
// The definition they complete is ./index.ts.

import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseVersion, type ServiceAdeHost, type Version } from "../core.ts";

const run = promisify(execFile);

export const orcaHost: ServiceAdeHost = {
  desktopVersion: (settings) => desktopOrcaVersion(settings.versionSeconds),
};

/**
 * The Orca desktop app's version on this computer, or null when it is not installed. On macOS it is the app bundle's version
 * (/Applications or ~/Applications); on Linux the CLI the .deb or .rpm installs (/usr/bin/orca-ide) or the one the AppImage registers
 * (~/.local/bin/orca-ide), asked for its version.
 */
export async function desktopOrcaVersion(versionSeconds: number): Promise<Version | null> {
  const home = homedir();
  if (process.platform === "darwin") {
    for (const app of ["/Applications/Orca.app", join(home, "Applications", "Orca.app")]) {
      const version = await bundleVersion(join(app, "Contents", "Info.plist"), versionSeconds);
      if (version !== null) return version;
    }
    return null;
  }
  if (process.platform !== "linux") return null;
  for (const cli of ["/usr/bin/orca-ide", join(home, ".local", "bin", "orca-ide")]) {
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

/** CFBundleShortVersionString of an app's Info.plist: read as XML, else by plutil for a binary plist. Null when there is none. */
export async function bundleVersion(plist: string, versionSeconds: number): Promise<Version | null> {
  const text = await readFile(plist, "utf8").catch(() => null);
  if (text === null) return null;
  const xml = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(text);
  if (xml) return parseVersion(xml[1]!);
  try {
    const { stdout } = await run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist], { timeout: versionSeconds * 1000 });
    return parseVersion(stdout);
  } catch {
    return null;
  }
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isFile(), () => false);
}
