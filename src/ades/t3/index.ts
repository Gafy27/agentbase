// T3 Code as a service ADE (src/ades/core.ts). Everything T3 specific is here: the release artifact, the probe and preload files, the launch
// and pairing commands, the link format, the DPoP version rule, and where the desktop app's CLI is. The numbers (port, prefix, unit, release
// base, pairing label) are in config (`ades.t3`).

import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { ServiceAde } from "../../config.ts";
import { compareVersions, parseVersion, Version, type ServiceAdeDef } from "../core.ts";
import { pairingCommand } from "./relay/protocol.ts";

const run = promisify(execFile);

/** The first T3 whose desktop app pairs with DPoP and whose server asks for it (both advertise `accessTokenRenewal`). */
export const DPOP_SINCE = "0.1.11-nightly.20261118.4903";

/** The idle probe: agentbase runs it before it changes a running T3, and the instabox guest agent runs it too. It reads T3's database read-only and prints `{"busy": ...}`. */
const PROBE = new URL("./probe.cjs", import.meta.url);
/** The preload `t3 serve` loads: it puts the public host back in `Host` for a request the instabox proxy forwarded. */
const PRELOAD = new URL("./forwarded-host.cjs", import.meta.url);
/** The startup script: it adds the agents T3 does not drive by itself (the Grok CLI) as T3 providers, once per data directory. */
const PROVIDERS = new URL("./providers.cjs", import.meta.url);

const PreloadFile = "forwarded-host.cjs";

/** The pairing output: the `Token: <code>` line `t3 pair` prints. */
const CodeLine = z.string().regex(/^[^\s]+$/);

export const t3: ServiceAdeDef = {
  name: "t3",
  label: "T3 Code",
  removeFrom: "Settings → Environments",
  settings: (cfg) => cfg.ades.t3,
  // Builds before agentbase was open-sourced named the unit after InstaBox and put the probe in InstaBox's activity directory everywhere.
  legacy: { units: ["t3-instabox"], probeDirs: ["/usr/local/lib/instabox/activity.d"] },
  artifact: (version: Version) => `t3-${version}-linux-x64.tar.gz`,
  binary: "t3",
  probe: await readFile(PROBE, "utf8"),
  probeRuntime: "node",
  preload: {
    file: PreloadFile,
    script: await readFile(PRELOAD, "utf8"),
    option: (path) => `--require=${path}`,
  },
  startup: { file: "providers.cjs", script: await readFile(PROVIDERS, "utf8") },
  launch: (svc: ServiceAde) => `t3 serve --host 0.0.0.0 --port ${svc.port} --base-dir "$base" "$workdir"`,
  pairing: (svc: ServiceAde) => `t3 pair --base-dir "$base" --label '${svc.pairLabel}'`,
  ready: "userdata/server-runtime.json",
  publicReady: "/.well-known/t3/environment",
  parseCode(stdout: string): string | null {
    const line = stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("Token:"));
    const code = line?.slice("Token:".length).trim() ?? "";
    return CodeLine.safeParse(code).success ? code : null;
  },
  link(publicUrl: string, code: string): string {
    return `t3code://pair?pairingUrl=${encodeRust(`${publicUrl.replace(/\/+$/, "")}/pair#token=${code}`)}`;
  },
  dpop: (desktop: Version, server: Version | null) => {
    const since = Version.parse(DPOP_SINCE);
    return compareVersions(desktop, since) >= 0 && server !== null && compareVersions(server, since) >= 0;
  },
  desktopVersion: (cfg) => desktopT3Version(cfg.ades.t3.versionSeconds),
  relay: (hub) => ({
    takes: (desktop) => hub.takes(desktop),
    pairing: (svc) => pairingCommand(svc.pairLabel, hub.settings.pairingTtlMinutes),
    start: (sandbox, upstream, ops) => hub.start(sandbox, upstream, ops),
  }),
};

/** Percent-encodes every byte but the unreserved ones, as the desktop app's own link does. */
export function encodeRust(text: string): string {
  let out = "";
  for (const b of Buffer.from(text, "utf8")) {
    out += /[A-Za-z0-9\-_.~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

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
