// T3 Code as a paired app (src/ades/core.ts, kind `pair`). Everything T3 specific that the Worker also runs is here: the release artifact, the
// probe and preload files (text from ADE_SCRIPTS), the launch and pairing commands, the link format and the DPoP version rule. Node-only parts
// (the desktop app's version on this computer, the relay) are in ./host.ts, which only the local server imports. Its numbers (port, prefix,
// release base, relay limits) are its defaults in ./settings.ts, which a person's `ades.t3` block overrides.

import { z } from "zod";
import { compareVersions, parseVersion, Version, type ServiceAde, type ServiceAdeDef } from "../core.ts";
import { ADE_SCRIPTS } from "../scripts.generated.ts";
import { T3_DEFAULTS } from "./settings.ts";

/** The scheme of T3 Code's pairing link. The desktop app opens a link of this scheme and no other. */
const T3_SCHEME = "t3code";

/** The first T3 whose desktop app pairs with DPoP and whose server asks for it (both advertise `accessTokenRenewal`). */
export const DPOP_SINCE = "0.1.11-nightly.20261118.4903";

const PreloadFile = "forwarded-host.cjs";

/** The pairing output: the `Token: <code>` line `t3 pair` prints. */
const CodeLine = z.string().regex(/^[^\s]+$/);

export const t3: ServiceAdeDef = {
  kind: "pair",
  name: "t3",
  defaults: T3_DEFAULTS,
  scheme: T3_SCHEME,
  label: "T3 Code",
  removeFrom: "Settings → Environments",
  // Builds before agentbase was open-sourced named the unit after InstaBox and put the probe in InstaBox's activity directory everywhere.
  legacy: { units: ["t3-instabox"], probeDirs: ["/usr/local/lib/instabox/activity.d"] },
  arches: ["x64"],
  artifact: (version: Version, arch) => `t3-${version}-linux-${arch}.tar.gz`,
  binary: "t3",
  probe: ADE_SCRIPTS["t3/probe.cjs"],
  probeRuntime: "node",
  preload: {
    file: PreloadFile,
    script: ADE_SCRIPTS["t3/forwarded-host.cjs"],
    option: (path) => `--require=${path}`,
  },
  startup: { file: "providers.cjs", script: ADE_SCRIPTS["t3/providers.cjs"] },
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
    return `${T3_SCHEME}://pair?pairingUrl=${encodeRust(`${publicUrl.replace(/\/+$/, "")}/pair#token=${code}`)}`;
  },
  dpop: (desktop: Version, server: Version | null) => {
    const since = Version.parse(DPOP_SINCE);
    return compareVersions(desktop, since) >= 0 && server !== null && compareVersions(server, since) >= 0;
  },
};

/** Percent-encodes every byte but the unreserved ones, as the desktop app's own link does. */
export function encodeRust(text: string): string {
  let out = "";
  for (const b of Buffer.from(text, "utf8")) {
    out += /[A-Za-z0-9\-_.~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
