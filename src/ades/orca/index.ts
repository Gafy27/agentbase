// Orca (Stably AI's ADE, github.com/stablyai/orca) as a paired app (src/ades/core.ts, kind `pair`), on every provider that publishes a port.
// Orca ships a headless Linux server, `orca-ide serve`, as a server-only tarball with its own Node: agentbase installs the desktop app's
// version of it, runs it as the service, and makes a pairing link with `orca-ide pair --address <published URL>`. The link carries the
// server's WebSocket endpoint, a device token and the server's public key (pinned at pairing, end to end encrypted), so the desktop app
// connects straight to the published port. Orca does not open its own pairing links from the system, so the desktop app shows the link to
// paste into Orca (pasteInto). InstaADE (github.com/InsForge/instaADE) reaches Orca over SSH on InstaBox only; its idle probe's rules are
// the ones ./probe.cjs follows.

import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { parseVersion, Version, type ServiceAde, type ServiceAdeDef } from "../core.ts";

const run = promisify(execFile);

/** The scheme of Orca's pairing link (`orca://pair?code=...`). */
const ORCA_SCHEME = "orca";

/** The idle probe: agentbase runs it before it changes a running Orca, and the idle check and InstaBox's guest agent run it too. */
const PROBE = new URL("./probe.cjs", import.meta.url);

/** Where Orca's server is installed on the sandbox and where its releases come from. A person's `ades.orca` block overrides these. */
export const ORCA_DEFAULTS = {
  prefix: "/opt/orca",
  bin: "/usr/local/bin/orca-ide",
  port: 6768,
  releases: "https://github.com/stablyai/orca/releases/download",
} as const;

/** What `orca-ide pair --json` prints: the runtime's reply, whose result is the pairing offer. */
const PairReply = z.object({
  result: z.object({
    available: z.literal(true),
    scope: z.literal("runtime"),
    pairingUrl: z.string().regex(/^orca:\/\/pair\?code=[A-Za-z0-9_-]+$/),
  }),
});

/** The part of the offer inside the code that agentbase checks: the endpoint the desktop app will dial. */
const Offer = z.object({ endpoint: z.string() });

/** Orca's server, run as the sandbox user with its data in `$base`, so each machine identity has its own profile and pairings. */
const orcaCommand = (svc: ServiceAde, args: string) =>
  `env ORCA_USER_DATA_PATH="$base" ORCA_INSTANCE_ID="$identity" ${svc.bin} ${args}`;

export const orca: ServiceAdeDef = {
  kind: "pair",
  name: "orca",
  defaults: ORCA_DEFAULTS,
  scheme: ORCA_SCHEME,
  label: "Orca",
  removeFrom: "Settings → Remote Orca Servers",
  pasteInto: "Settings → Remote Orca Servers → Add Server",
  arches: ["x64", "arm64"],
  artifact: (_version: Version, arch) => `orca-server-linux-${arch}.tar.gz`,
  checksums: "orca-server-sha256sums.txt",
  binary: "bin/orca-ide",
  probe: await readFile(PROBE, "utf8"),
  probeRuntime: "node",
  // orcad writes orca-runtime.json, with its pid and transports, once it serves.
  ready: "orca-runtime.json",
  publicReady: "/",
  // The service owns restarts and the version (installService installs the desktop app's own), so no --supervise: Orca's supervisor
  // would update the server from a paired desktop into its data directory, past agentbase's idle check. --no-pairing keeps a pairing
  // link out of the log; links come from `orca-ide pair`. Requests reach it through the provider's proxy, whose address Orca would refuse
  // as public: --allow-public lets them in. A connection still needs a device token from a pairing, and its traffic is end to end
  // encrypted to the key the link pins.
  launch: (svc: ServiceAde) => orcaCommand(svc, `serve --port ${svc.port} --bind 0.0.0.0 --allow-public --no-pairing`),
  // The address is the published URL (PUBLIC_URL_FILE, written before the pairing runs); Orca turns https into wss. --rotate retires the
  // earlier unused link, so each pairing gives one link and the last one is the only one that works.
  pairing: (svc: ServiceAde) => `url=$(cat "$dir/public-url")\n${orcaCommand(svc, `pair --address "$url" --rotate --json`)}`,
  parseCode(stdout: string): string | null {
    const start = stdout.indexOf("{");
    const end = stdout.lastIndexOf("}");
    if (start < 0 || end < start) return null;
    let reply: unknown;
    try {
      reply = JSON.parse(stdout.slice(start, end + 1));
    } catch {
      return null;
    }
    const parsed = PairReply.safeParse(reply);
    return parsed.success ? parsed.data.result.pairingUrl.slice(`${ORCA_SCHEME}://pair?code=`.length) : null;
  },
  link(publicUrl: string, code: string): string {
    const endpoint = offerEndpoint(code);
    if (endpoint === null) throw new Error("Orca's pairing code is not one agentbase can read");
    if (new URL(endpoint).host !== new URL(publicUrl).host) {
      throw new Error(`Orca's pairing link dials ${new URL(endpoint).host}, not the published address ${new URL(publicUrl).host}`);
    }
    return `${ORCA_SCHEME}://pair?code=${code}`;
  },
  desktopVersion: (settings) => desktopOrcaVersion(settings.versionSeconds),
};

/** The endpoint an Orca pairing code names, or null when the code is not a v2 offer. */
export function offerEndpoint(code: string): string | null {
  try {
    const offer = Offer.safeParse(JSON.parse(Buffer.from(code, "base64url").toString("utf8")));
    if (!offer.success) return null;
    const url = new URL(offer.data.endpoint);
    return url.protocol === "wss:" || url.protocol === "ws:" ? url.href : null;
  } catch {
    return null;
  }
}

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
