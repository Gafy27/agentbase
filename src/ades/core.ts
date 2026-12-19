// Service ADEs: an app that runs on a sandbox as a systemd unit on a fixed port, and is paired with the desktop app by a link. The machinery
// is the same for every such ADE: install a pinned version under a prefix, link its binary onto PATH, run it as a unit that restarts only
// while its probe says it is idle, publish its port, and make a pairing link. An ADE's own facts (its artifact, probe, launch and pairing
// commands, and link format) are in its folder (src/ades/<name>/index.ts); its numbers are its defaults there, which config's block over them (settingsOf). The scripts
// are pure functions of those, so the tests read their text, and the flows take a small set of sandbox calls, so a fake tests them.

import { createHash } from "node:crypto";
import { z } from "zod";
import { MAX_PORT, type Config } from "../config.ts";
import type { PortAddress } from "../sandbox/port.ts";
import type { Supervisor } from "../sandbox/sandbox.ts";
import { quote } from "../sandbox/shell.ts";
import { waitFor } from "../sandbox/wait.ts";
import { AGENT_LIST } from "../agents/registry.ts";
import type { RelayOps } from "./t3/relay/index.ts";

const Positive = z.number().int().positive();

/** A paired app's settings: where it lives on the sandbox, its unit and port, the releases it is downloaded from, and its pairing label. */
export const ServiceAdeSettingsSchema = z.object({
  prefix: z.string().min(1),
  bin: z.string().min(1),
  /** The systemd unit name. Unset: agentbase-<ade name>. A unit an older build installed under another name is moved (ServiceAdeDef.legacy). */
  unit: z.string().min(1).optional(),
  port: Positive.max(MAX_PORT),
  /** The project directory the server runs in. Made by the launcher. A shell word: `$HOME` is expanded on the sandbox. */
  workdir: z.string().min(1).default("$HOME/workspace"),
  /** Where the idle probe is installed. Unset: the provider's own activity directory when it has one (InstaBox), else agentbase's. */
  probeDir: z.string().min(1).optional(),
  releases: z.url(),
  pairLabel: z.string().min(1).default("agentbase"),
  /** How long a `--version` may take before it counts as not answering. */
  versionSeconds: Positive.default(5),
  /** How long the setup waits for the server to answer after its unit starts. */
  startSeconds: Positive.default(60),
});
export type ServiceAdeSettings = z.output<typeof ServiceAdeSettingsSchema>;
/** One paired app's settings with the unit and the probe directory chosen (serviceSettings). */
export type ServiceAde = ServiceAdeSettings & { unit: string; probeDir: string };

/** A paired app's settings for a config: its defaults, with its block of config (`ades.<name>`) over them. Throws when a value is not valid. */
export function settingsOf(def: Pick<ServiceAdeDef, "name" | "defaults">, cfg: Config): ServiceAdeSettings {
  return ServiceAdeSettingsSchema.parse({ ...def.defaults, ...cfg.ades[def.name] });
}

/** A CPU architecture a release has a Linux build for, in the names releases use. */
export const Arch = z.enum(["x64", "arm64"]);
export type Arch = z.infer<typeof Arch>;
/** What `uname -m` says on each architecture. */
const UNAME: Record<Arch, string> = { x64: "x86_64|amd64", arm64: "aarch64|arm64" };

/** A version an install script may name: semver's shape, with only characters that are safe in a shell word. */
export const Version = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/, "must be a version such as 0.1.12 or 0.1.11-nightly.20261118.4903");
export type Version = z.infer<typeof Version>;

/** What a service script prints, on its own line, when the ADE is busy and the change waits. The exit status stays 0, so every provider reports it alike. */
export const BUSY_MARK = "agentbase: busy, change deferred";
/** What a service script prints, on its own line, when the idle probe could not tell (it failed, or printed no verdict), then the probe's own words. Nothing changes. */
export const PROBE_FAILED_MARK = "agentbase: idle probe failed";

/** The sandbox calls the flows use. A driver with a port and an exec satisfies it. */
export interface AdeOps {
  resume(id: string): Promise<void>;
  run(id: string, command: string): Promise<string>;
  /** Runs a command as root (src/ports.ts runAsRoot): the steps that write under the prefix, the probe directory, PATH and systemd. */
  runAsRoot(id: string, command: string): Promise<string>;
  /** Absent for a provider that cannot publish a port: the flows say so by name and stop (src/sandbox/port.ts). */
  publishPort?(id: string, port: number): Promise<PortAddress>;
  /** Waits until the published URL answers over HTTP, so a link is never returned before the desktop app can reach it. Absent: no wait. */
  awaitReachable?(url: string): Promise<void>;
}

/**
 * The file in the data directory that holds the address the port is published at, written by the pairing flow before it makes a link.
 * A preload reads it (named by PUBLIC_URL_ENV) to know which requests came through the published port. It is replaced by a rename.
 */
export const PUBLIC_URL_FILE = "public-url";
/** The file, beside the launcher, that holds the PATH the provider's exec gives the sandbox user: the launcher runs the service with it. */
export const PATH_FILE = "path";
/** The variable the launcher sets, for a preload, to the path of PUBLIC_URL_FILE. */
export const PUBLIC_URL_ENV = "AGENTBASE_PUBLIC_URL_FILE";

/** One service ADE's own facts. Its folder exports one of these; the numbers it runs with come from config. */
/**
 * One paired app's own facts, the `pair` kind of ADE (src/ades/registry.ts). Its folder exports one of these. Its numbers are its defaults,
 * which a person's block in config (`ades.<name>`) overrides.
 */
export interface ServiceAdeDef {
  readonly kind: "pair";
  /** The config key (`ades.<name>`). Lowercase letters, digits and dashes. It names the unit, the probe and the data directory. */
  readonly name: string;
  /** The settings it starts from. Every value is one the schema accepts, so an ADE with a new port or prefix changes only here. */
  readonly defaults: Partial<z.input<typeof ServiceAdeSettingsSchema>>;
  /** The scheme of its pairing link (`<scheme>://...`). The desktop app opens a link of this scheme and no other. */
  readonly scheme: string;
  /**
   * Names an older build installed this ADE under, which the root step moves away from: a systemd unit of another name is stopped and
   * removed before the current one starts, and the probe is removed from another directory. Absent when there were none.
   */
  readonly legacy?: { readonly units: readonly string[]; readonly probeDirs: readonly string[] };
  /** The name a window shows. */
  readonly label: string;
  /** Where the ADE keeps the list of machines it pairs with, in its own words, for the note a delete shows: "Settings → Environments". */
  readonly removeFrom: string;
  /** The CPU architectures it has a Linux build for. The install step picks the sandbox's own and refuses any other, by name. */
  readonly arches: readonly Arch[];
  /** The release artifact's file name for a version and an architecture, in the release at `<releases>/v<version>/`. */
  artifact(version: Version, arch: Arch): string;
  /** The file beside the artifact in the same release that lists the SHA-256 sums (`<sum>  <file>` lines). Absent: `SHA256SUMS`. */
  readonly checksums?: string;
  /** The binary inside a version's directory: `<prefix>/<version>/<binary>`. */
  readonly binary: string;
  /**
   * The idle probe: the service step runs it before it changes a running ADE, and the instabox guest agent runs it from the probe directory.
   * It prints `{"busy": bool, "reason": ...}` and exits 0, or exits non-zero with its reason on stderr. The service step sets
   * AGENTBASE_BASE_DIR to the server's data directory.
   */
  readonly probe: string;
  /** The program the service step runs the probe with (`node`), so the probe needs no executable mount: a sandbox's /tmp may be noexec. It must be on the image. */
  readonly probeRuntime: string;
  /** A file the unit loads beside the launcher, and the environment lines that load it. Absent when the ADE needs none. */
  readonly preload?: { file: string; script: string; option(path: string): string };
  /**
   * A script the launcher runs with `probeRuntime` before it starts the server, with the data directory (`$base`) as its one argument: for
   * setup the ADE reads at start, such as its own settings. The server is not running then. A failure is logged and the server starts anyway.
   * Absent when the ADE needs none.
   */
  readonly startup?: { file: string; script: string };
  /** The file under the data directory that exists once the server answers (the server writes it at each start). */
  readonly ready: string;
  /** A path on the published URL that answers once the server can be paired (the desktop app fetches it first). Absent: pairing does not wait. */
  readonly publicReady?: string;
  /** The command the launcher runs. It may use `$base` (the data directory for this machine) and `$HOME`. */
  launch(svc: ServiceAde): string;
  /** The shell command that creates a pairing and prints its code on a line the `parseCode` reads. */
  pairing(svc: ServiceAde): string;
  parseCode(stdout: string): string | null;
  /** The link that pairs the desktop app with the published URL and a code. The link is a secret: it is returned once and never stored. */
  link(publicUrl: string, code: string): string;
  /**
   * Where in the desktop app a person pastes the link, for an app that does not open its own pairing links from the system ("Settings →
   * Remote Orca Servers → Add Server"). The desktop app then shows the link to copy rather than opening it. Absent: the link is opened.
   */
  readonly pasteInto?: string;
  /** True when pairing uses DPoP, which needs the sandbox's current setup (its preload). Absent: pairing never needs the setup. */
  readonly dpop?: (desktop: Version, server: Version | null) => boolean;
  /**
   * The relay this ADE pairs through on this computer (src/ades/t3/relay for T3 Code). The server creates one per ADE that has one, and the
   * pairing flow uses it for the desktop versions it takes (relayFlowOf). Absent: no relay.
   */
  readonly relay?: {
    create(cfg: Config, key: Buffer): AdeRelay;
    /** The command that prints the relay's pairing credential, for this paired app's settings. */
    pairing(svc: ServiceAde, cfg: Config): string;
  };
  /** The desktop app's version on this computer, or null when it is not installed. */
  desktopVersion(settings: ServiceAdeSettings): Promise<Version | null>;
}

/** A relay a paired app pairs through (src/ades/t3/relay/hub.ts is one): it takes a desktop version, starts a sandbox's relay and stops it. */
export interface AdeRelay {
  takes(desktop: string): boolean;
  start(sandbox: string, upstream: string, ops: RelayOps): Promise<{ url: string; code: string }>;
  restore(sandbox: string, ops: RelayOps): Promise<unknown>;
  stop(sandbox: string): Promise<void>;
  close(): Promise<void>;
}

/** Where an idle probe goes on a provider with no activity directory of its own. agentbase's own path on the sandbox. */
export const AGENTBASE_PROBE_DIR = "/usr/local/lib/agentbase/activity.d";

/**
 * One ADE's settings for one provider: config.json's block, with the unit (default agentbase-<name>) and the probe directory (config, else
 * the provider's own activity directory, else AGENTBASE_PROBE_DIR) chosen.
 */
export function serviceSettings(def: ServiceAdeDef, cfg: Config, provider: { activityProbeDir?(cfg: Config): string }): ServiceAde {
  const own = settingsOf(def, cfg);
  return { ...own, unit: own.unit ?? `agentbase-${def.name}`, probeDir: own.probeDir ?? provider.activityProbeDir?.(cfg) ?? AGENTBASE_PROBE_DIR };
}

/** The units and probe directories an older build used that differ from the current ones. */
const legacyOf = (def: ServiceAdeDef, svc: ServiceAde) => ({
  units: (def.legacy?.units ?? []).filter((u) => u !== svc.unit),
  probeDirs: (def.legacy?.probeDirs ?? []).filter((d) => d !== svc.probeDir),
});

/** The semver comparison: negative, zero or positive as `a` is older, equal or newer than `b`. A release is newer than its pre-releases. */
export function compareVersions(a: Version, b: Version): number {
  const split = (v: string): [string, string] => {
    const i = v.search(/[-+]/);
    return i < 0 ? [v, ""] : [v.slice(0, i), v.slice(i + 1)];
  };
  const [coreA, preA] = split(a);
  const [coreB, preB] = split(b);
  const na = coreA.split(".").map(Number);
  const nb = coreB.split(".").map(Number);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const x = na[i] ?? 0;
    const y = nb[i] ?? 0;
    if (x !== y) return Math.sign(x - y);
  }
  if (preA === preB) return 0;
  if (preA === "") return 1;
  if (preB === "") return -1;
  const ia = preA.split(".");
  const ib = preB.split(".");
  for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
    const x = ia[i]!;
    const y = ib[i]!;
    if (x === y) continue;
    const dx = /^\d+$/.test(x);
    const dy = /^\d+$/.test(y);
    if (dx && dy) return Math.sign(Number(x) - Number(y));
    if (dx !== dy) return dx ? -1 : 1; // a number sorts before text
    return x < y ? -1 : 1;
  }
  return Math.sign(ia.length - ib.length);
}

/** The version a `--version` output names, or null. Takes `t3 v0.1.10` and `0.1.11-nightly.20261119.4918` alike. */
export function parseVersion(out: string): Version | null {
  for (const token of out.split(/\s+/)) {
    const parsed = Version.safeParse(token.startsWith("v") ? token.slice(1) : token);
    if (parsed.success) return parsed.data;
  }
  return null;
}

/** The directory a service keeps its launcher, preload and setup in, in the sandbox. One place builds it, so every script agrees. */
export const serviceDataDir = (def: Pick<ServiceAdeDef, "name">) => `$HOME/.local/share/${def.name}-agentbase`;
/** The base a service keeps its state under, per machine identity (see identityLines). */
const serviceBaseDir = (def: Pick<ServiceAdeDef, "name">) => `$HOME/.${def.name}-agentbase`;

/**
 * Sets `base`: the data directory for this machine. Its name is the machine's id (`/etc/machine-id`), or, when the image has none, a random
 * id kept beside the service, so the directory is the same on every start.
 */
function identityLines(def: ServiceAdeDef): string[] {
  const dir = serviceDataDir(def);
  return [
    `dir="${dir}"`,
    "identity=$(cat /etc/machine-id 2>/dev/null || true)",
    `case "$identity" in ''|*[!a-f0-9]*) mkdir -p "$dir"; [ -s "$dir/identity" ] || od -An -N16 -tx1 /dev/urandom | tr -d ' \\n' > "$dir/identity"; identity=$(cat "$dir/identity") ;; esac`,
    `base="${serviceBaseDir(def)}/$identity"`,
  ];
}

/** The files a service is made of. They are written as text into the sandbox, and their hash names the setup (`setupId`). */
function parts(def: ServiceAdeDef, svc: ServiceAde) {
  const dir = serviceDataDir(def);
  const preload = def.preload;
  const startup = def.startup;
  const unit = [
    "[Unit]",
    `Description=${def.label} on the sandbox`,
    "After=network-online.target",
    "StartLimitIntervalSec=300",
    "StartLimitBurst=10",
    "[Service]",
    "User=$(id -u)",
    "Environment=HOME=$HOME LANG=en_US.UTF-8 XDG_RUNTIME_DIR=/run/user/$(id -u)",
    `ExecStart=${dir}/start`,
    "Restart=on-failure",
    "RestartSec=3",
    "[Install]",
    "WantedBy=multi-user.target",
  ].join("\n");
  const launcher = [
    "#!/bin/sh",
    "set -eu",
    // The service starts the agent CLIs (T3 runs claude and codex), so it gets the PATH agentbase's own commands run with on this sandbox,
    // which the stage step records (PATH_FILE): that is where the image put them, which differs by provider (an npm prefix, a version
    // manager). The fixed entries are the floor, for a setup from before the record.
    `recorded=$(cat "${dir}/${PATH_FILE}" 2>/dev/null || true)`,
    'PATH="$HOME/.local/bin${recorded:+:$recorded}:/usr/local/bin:/usr/bin:/bin"',
    "export PATH",
    // The agents the service starts use their own default homes, where agentbase keeps their logins in step with the stored ones
    // (src/ades/logins.ts), whatever the image's environment names. A home or a key set in the ADE's own settings still wins: the ADE sets
    // those on the agent it starts, over this environment.
    `unset ${AGENT_LIST.map((a) => a.home.env).join(" ")}`,
    ...identityLines(def),
    // The startup script runs before the preload is exported, so it does not load it, and its failure does not stop the server.
    ...(startup ? [`${def.probeRuntime} "${dir}/${startup.file}" "$base" || echo "agentbase: ${startup.file} failed; starting ${def.label} anyway" >&2`] : []),
    // The preload is loaded by the launcher, so both supervisors (the systemd unit runs this launcher too) get it.
    ...(preload ? [`export ${PUBLIC_URL_ENV}="${dir}/${PUBLIC_URL_FILE}"`, `export NODE_OPTIONS="${preload.option(`${dir}/${preload.file}`)}"`] : []),
    `workdir=${svc.workdir}`,
    'mkdir -p "$workdir" && cd "$workdir"',
    `exec ${def.launch(svc)}`,
  ].join("\n");
  return { dir, unit, launcher, probe: def.probe, preload, startup };
}

/** Names the service part of the setup: any change to its files, port, unit or paths gives a new id. The version is not part of it. */
export function setupId(def: ServiceAdeDef, svc: ServiceAde): string {
  const p = parts(def, svc);
  return createHash("sha256").update(JSON.stringify([p.unit, p.launcher, p.probe, p.preload?.script ?? "", p.startup?.script ?? "", svc.port, svc.prefix, svc.probeDir])).digest("hex").slice(0, 16);
}

/**
 * The install step: picks the artifact for the sandbox's architecture, downloads it and the release's checksum list, checks it, and unpacks
 * it under the prefix. Idempotent. It runs as root (AdeOps.runAsRoot), so it calls no sudo.
 */
export function installScript(def: ServiceAdeDef, svc: ServiceAde, version: Version): string {
  const base = `${svc.releases}/v${version}`;
  const sums = def.checksums ?? "SHA256SUMS";
  return [
    "set -eu",
    `v=${version}`,
    `if [ ! -x "${svc.prefix}/$v/${def.binary}" ]; then`,
    "  machine=$(uname -m)",
    '  case "$machine" in',
    ...def.arches.map((arch) => `    ${UNAME[arch]}) file=${quote(def.artifact(version, arch))} ;;`),
    `    *) echo "${def.label} ${version} has no build for this machine's architecture ($machine): it has ${def.arches.join(", ")}" >&2; exit 1 ;;`,
    "  esac",
    "  tmp=$(mktemp -d)",
    "  trap 'rm -rf \"$tmp\"' EXIT",
    `  curl -fsSL -o "$tmp/$file" "${base}/$file" || { echo "${def.label} ${version} has no $file in its release at ${base}" >&2; exit 1; }`,
    `  curl -fsSL -o "$tmp/${sums}" "${base}/${sums}" || { echo "${def.label} ${version} has no ${sums} in its release at ${base}" >&2; exit 1; }`,
    `  awk -v f="$file" '$2 == f || $2 == "*" f' "$tmp/${sums}" > "$tmp/want"`,
    `  [ -s "$tmp/want" ] || { echo "no checksum for $file in ${sums}" >&2; exit 1; }`,
    '  (cd "$tmp" && sha256sum -c --quiet want)',
    `  install -d -m 0755 "${svc.prefix}/$v"`,
    `  tar -xzf "$tmp/$file" -C "${svc.prefix}/$v" --strip-components=1 --no-same-owner`,
    "fi",
  ].join("\n");
}

/** How a sandbox keeps the service running (src/sandbox/sandbox.ts): `systemd` has a unit that restarts it and starts it at boot; `process` is a loop, started by the flows when it is not running. */

/** Starts the process supervisor's loop for the service whose data directory is `$dir`, in its own session, and records its pid. */
const START_LOOP = `setsid sh "$dir/run" </dev/null >>"$dir/log" 2>&1 & echo $! > "$dir/pid"`;

/**
 * Starts again every process-supervised service loop on the sandbox whose process is gone: for a provider whose stopped sandbox comes back
 * with its disk and without its processes (Driver.dropsProcesses, src/sandbox/adapter.ts). A loop whose recorded pid still runs it is left
 * alone. The pid is checked against the process's own command line, since a sandbox that came back numbers its processes afresh.
 */
export const REVIVE_LOOPS_SCRIPT = [
  `for run in ${serviceDataDir({ name: "*" }).replace("$HOME", '"$HOME"')}/run; do`,
  '  [ -f "$run" ] || continue',
  '  dir=${run%/run}',
  '  pid=$(cat "$dir/pid" 2>/dev/null || true)',
  `  if [ -n "$pid" ] && tr '\\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -qF "$run"; then continue; fi`,
  `  ${START_LOOP}`,
  "done",
  "true",
].join("\n");

/** What the activity script prints for an ADE, before its name and the probe's verdict or `failed`. */
export const ACTIVITY_MARK = "agentbase-ade";

/**
 * The shell lines that print one line, `agentbase-ade <name> <verdict JSON>`, or `agentbase-ade <name> failed` when its installed idle probe
 * failed or is not there, for the idle check (src/session/idle.ts). Run in a subshell, so its variables stay in it; it always exits 0.
 */
export function activityLines(def: ServiceAdeDef, svc: ServiceAde): string {
  const lines = [
    ...identityLines(def),
    `if out=$(AGENTBASE_BASE_DIR="$base" ${def.probeRuntime} ${svc.probeDir}/${def.name} 2>/dev/null); then`,
    `  printf '${ACTIVITY_MARK} %s %s\\n' ${quote(def.name)} "$(printf %s "$out" | head -1)"`,
    `else echo ${ACTIVITY_MARK} ${quote(def.name)} failed; fi`,
  ];
  return `(${lines.join("\n")}) || true`;
}

/** The probe's verdict in an activity line: busy, and the ADE's event counter when it gives one. Null when the probe failed or said nothing. */
export function readActivityVerdict(rest: string): { busy: boolean; seq: number | null } | null {
  const parsed = z.object({ busy: z.boolean(), seq: z.number().optional() }).safeParse(safeJson(rest));
  return parsed.success ? { busy: parsed.data.busy, seq: parsed.data.seq ?? null } : null;
}

/** The shell test that is true while the service runs. */
const running = (def: ServiceAdeDef, svc: ServiceAde, supervisor: Supervisor): string =>
  supervisor === "systemd"
    ? [svc.unit, ...legacyOf(def, svc).units].map((unit) => `systemctl is-active -q ${unit}`).join(" || ")
    : `pid=$(cat "$dir/pid" 2>/dev/null || true); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null`;

/** What the stage step prints, on its own line, when it staged a change: the staging directory, then 0 or 1 for relink, changed, running, first. */
export const STAGED_MARK = "agentbase: staged";

/** What the stage step decided, which the root and start steps act on. */
export interface Staged {
  /** The staging directory (mktemp -d) that holds the new probe, preload and unit. */
  dir: string;
  /** The version's binary is not the one linked onto PATH. */
  relink: boolean;
  /** A file of the setup differs from the one in place, or the setup id was not recorded. */
  changed: boolean;
  /** The service was running when the step began. */
  running: boolean;
  /** No systemd unit was installed before (systemd only). */
  first: boolean;
}

/** The stage step's decision, read from its output. Null when it printed none. A staging directory is an absolute path of plain characters. */
export function readStaged(out: string): Staged | null {
  const m = new RegExp(`^${STAGED_MARK} (/[\\w./-]+) ([01]) ([01]) ([01]) ([01])$`, "m").exec(out);
  if (!m) return null;
  return { dir: m[1]!, relink: m[2] === "1", changed: m[3] === "1", running: m[4] === "1", first: m[5] === "1" };
}

/**
 * The service's first step, as the sandbox user. With a version it also checks the link to that version; without one it keeps the linked
 * version (the refresh). The new files are staged in a directory of their own. If the service is running and something differs, the new
 * probe must say the ADE is idle first: else it prints BUSY_MARK with the probe's verdict, or PROBE_FAILED_MARK with the probe's own error
 * when it could not tell, and changes nothing. Otherwise it writes the user's own files (the launcher, the
 * loop, the preload) and prints STAGED_MARK with what it found, for the root step (rootScript) and the start step (startScript).
 */
export function stageScript(def: ServiceAdeDef, svc: ServiceAde, version: Version | null, supervisor: Supervisor): string {
  const p = parts(def, svc);
  const id = setupId(def, svc);
  const probe = `${svc.probeDir}/${def.name}`;
  const lines = [
    "set -eu",
    ...(version ? [`v=${version}`] : []),
    `probe=${probe}`,
    ...identityLines(def),
    'new=$(mktemp -d)',
    "busy=0",
    // The PATH this exec runs with, absolute entries only (an empty or relative entry would search the service's working directory).
    "recorded=; set -f; IFS=:; for entry in $PATH; do case \"$entry\" in /*) recorded=\"${recorded:+$recorded:}$entry\" ;; esac; done; unset IFS; set +f",
    `printf '%s\\n' "$recorded" > "$new/${PATH_FILE}"`,
    `cat > "$new/${def.name}-probe" <<'__PROBE_EOF__'`,
    p.probe.replace(/\n$/, ""),
    "__PROBE_EOF__",
    ...(p.preload ? [`cat > "$new/${p.preload.file}" <<'__PRELOAD_EOF__'`, p.preload.script.replace(/\n$/, ""), "__PRELOAD_EOF__"] : []),
    ...(p.startup ? [`cat > "$new/${p.startup.file}" <<'__STARTUP_EOF__'`, p.startup.script.replace(/\n$/, ""), "__STARTUP_EOF__"] : []),
    ...(supervisor === "systemd" ? [`cat > "$new/${def.name}.service" <<U`, p.unit, "U"] : []),
    "relink=0",
    ...(version ? [`if [ "$(readlink ${svc.bin})" != "${svc.prefix}/$v/${def.binary}" ]; then relink=1; fi`] : []),
    "changed=0",
    `cmp -s "$new/${def.name}-probe" "$probe" || changed=1`,
    `cmp -s "$new/${PATH_FILE}" "$dir/${PATH_FILE}" || changed=1`,
    ...(p.preload ? [`cmp -s "$new/${p.preload.file}" "$dir/${p.preload.file}" || changed=1`] : []),
    ...(p.startup ? [`cmp -s "$new/${p.startup.file}" "$dir/${p.startup.file}" || changed=1`] : []),
    ...(supervisor === "systemd" ? [`cmp -s "$new/${def.name}.service" /etc/systemd/system/${svc.unit}.service || changed=1`] : []),
    `[ "$(cat "$dir/setup" 2>/dev/null)" = "${id}" ] || changed=1`,
    `running=0; if ${running(def, svc, supervisor)}; then running=1; fi`,
    "failed=0; answer=",
    'if [ "$running" = 1 ] && { [ "$relink" = 1 ] || [ "$changed" = 1 ]; }; then',
    `  if answer=$(AGENTBASE_BASE_DIR="$base" ${def.probeRuntime} "$new/${def.name}-probe" 2>"$new/probe.err"); then`,
    "    case \"$answer\" in",
    "      *'\"busy\":false'*|*'\"busy\": false'*) ;;",
    "      *'\"busy\":true'*|*'\"busy\": true'*) busy=1 ;;",
    `      *) failed=1; echo "it printed no verdict: $answer" >> "$new/probe.err" ;;`,
    "    esac",
    "  else",
    "    failed=1",
    "  fi",
    "fi",
    'if [ "$failed" = 1 ]; then',
    `  echo "${PROBE_FAILED_MARK}: $(tail -c 600 "$new/probe.err" | tr '\n' ' ')"`,
    '  rm -rf "$new"',
    'elif [ "$busy" = 1 ]; then',
    `  echo "${BUSY_MARK}: $answer"`,
    '  rm -rf "$new"',
    "else",
    "  first=0",
    ...(supervisor === "systemd" ? [`  [ -e /etc/systemd/system/${svc.unit}.service ] || first=1`] : []),
    "  (umask 077",
    '  mkdir -p "$dir"',
    `  cat > "$dir/start" <<'S'`,
    p.launcher,
    "S",
    '  chmod 0700 "$dir/start"',
    ...(supervisor === "process"
      ? [`  cat > "$dir/run" <<'R'`, `#!/bin/sh`, `while :; do sh "${serviceDataDir(def)}/start"; sleep 3; done`, "R"]
      : []),
    `  cp "$new/${PATH_FILE}" "$dir/${PATH_FILE}.new"`,
    `  mv -f "$dir/${PATH_FILE}.new" "$dir/${PATH_FILE}"`,
    ...(p.preload ? [`  cp "$new/${p.preload.file}" "$dir/${p.preload.file}.new"`, `  mv -f "$dir/${p.preload.file}.new" "$dir/${p.preload.file}"`] : []),
    ...(p.startup ? [`  cp "$new/${p.startup.file}" "$dir/${p.startup.file}.new"`, `  mv -f "$dir/${p.startup.file}.new" "$dir/${p.startup.file}"`] : []),
    "  )",
    `  echo "${STAGED_MARK} $new $relink $changed $running $first"`,
    "fi",
  ];
  return lines.join("\n");
}

/**
 * The service's root step (AdeOps.runAsRoot): installs the staged probe, links the version onto PATH, and under systemd installs the unit
 * and starts it, or restarts it when something changed or it is not running. It calls no sudo.
 */
export function rootScript(def: ServiceAdeDef, svc: ServiceAde, version: Version | null, supervisor: Supervisor, staged: Staged): string {
  const dir = quote(staged.dir);
  const legacy = legacyOf(def, svc);
  const lines = [
    "set -eu",
    ...legacy.probeDirs.map((d) => `rm -f ${d}/${def.name}`),
    `install -d -m 0755 ${svc.probeDir}`,
    `install -m 0755 ${dir}/${def.name}-probe ${svc.probeDir}/${def.name}`,
    ...(version && staged.relink ? [`ln -sfn "${svc.prefix}/${version}/${def.binary}" ${svc.bin}`] : []),
  ];
  if (supervisor === "systemd") {
    lines.push(
      // A unit an older build installed under another name holds the port: it stops and goes before the current one starts.
      ...legacy.units.map((u) => `if [ -e /etc/systemd/system/${u}.service ]; then systemctl disable --now -q ${u} 2>/dev/null || true; rm -f /etc/systemd/system/${u}.service; fi`),
      `install -m 0644 ${dir}/${def.name}.service /etc/systemd/system/${svc.unit}.service`,
      "systemctl daemon-reload",
      `systemctl enable -q ${svc.unit}`,
      staged.first
        ? `systemctl start ${svc.unit}`
        : staged.relink || staged.changed
          ? `systemctl restart ${svc.unit}`
          : `systemctl is-active -q ${svc.unit} || systemctl restart ${svc.unit}`,
    );
  }
  return lines.join("\n");
}

/**
 * The service's last step, as the sandbox user: under the process supervisor it starts the loop when something changed or it is not
 * running; then it waits for the port to answer and records the setup id. It fails, with the log's end, when the server does not start.
 */
export function startScript(def: ServiceAdeDef, svc: ServiceAde, supervisor: Supervisor, staged: Staged): string {
  const id = setupId(def, svc);
  const restart = staged.relink || staged.changed || !staged.running;
  return [
    "set -eu",
    ...identityLines(def),
    "ok=0",
    ...(supervisor === "process" && restart
      ? [
          'pid=$(cat "$dir/pid" 2>/dev/null || true)',
          '[ -n "$pid" ] && kill -- -"$pid" 2>/dev/null || true',
          // The port is recorded here, after the root step has linked the binary: a provider that starts the loop on connect (E2B) waits
          // for the port file, and must not wait on a service the stage step has not yet been able to start.
          `printf '%s\\n' ${svc.port} > "$dir/port"`,
          START_LOOP,
        ]
      : []),
    `for _ in $(seq ${svc.startSeconds}); do`,
    `  if [ -s "$base/${def.ready}" ] && curl -s -o /dev/null http://127.0.0.1:${svc.port}/; then`,
    `    echo ${id} > "$dir/setup"; ok=1; break`,
    "  fi",
    "  sleep 1",
    "done",
    // No exit call: a sandbox shell's own EXIT handler could change an exit status, so the last command decides the result.
    `if [ "$ok" != 1 ]; then echo "${def.label} server did not start" >&2; tail -n 20 "$dir/log" >&2 2>/dev/null || true; false; fi`,
  ].join("\n");
}

/**
 * Records the published address in the data directory (PUBLIC_URL_FILE), by a rename so a reader never sees half of it. Only an http or
 * https URL is written. A preload reads it per change, so the running server needs no restart when the address changes.
 */
export function publicUrlScript(def: ServiceAdeDef, url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error(`${def.label}'s published address is not an http address: ${url}`);
  const file = `"$dir/${PUBLIC_URL_FILE}"`;
  return [
    "set -eu",
    ...identityLines(def),
    '(umask 077; mkdir -p "$dir")',
    `printf '%s\\n' ${quote(parsed.href)} > ${file}.new`,
    `mv -f ${file}.new ${file}`,
  ].join("\n");
}

/** Prints the installed version, whether the service runs, and the setup id its server was started with. */
export function versionScript(def: ServiceAdeDef, svc: ServiceAde, supervisor: Supervisor): string {
  const d = serviceDataDir(def);
  return [
    `${svc.bin} --version 2>/dev/null || true`,
    `dir="${d}"`,
    `if ${running(def, svc, supervisor)}; then echo running; fi`,
    `[ -f "$dir/setup" ] && echo "setup $(cat "$dir/setup")" || true`,
  ].join("; ");
}

/** What the sandbox runs: its version (null when none is installed), whether the service runs, and the setup id its server was started with. */
export function readServer(out: string): { version: Version | null; running: boolean; setup: string | null } {
  const lines = out.split("\n").map((l) => l.trim());
  const setup = lines.find((l) => l.startsWith("setup "))?.slice("setup ".length) ?? null;
  return { version: parseVersion(out), running: lines.includes("running"), setup };
}

export class AdeBusyError extends Error {}

/** The probe's verdict, as the service step passes it on. */
const Verdict = z.object({ busy: z.boolean(), reason: z.string().optional() });

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The rest of the line that starts with `mark: `, trimmed, or null when no line does. */
function markedLine(out: string, mark: string): string | null {
  const line = out.split("\n").find((l) => l.startsWith(mark));
  return line === undefined ? null : line.slice(mark.length).replace(/^:\s*/, "").trim();
}

/**
 * Runs the service steps: stage (as the user), then the system changes (as root), then start (as the user). A busy ADE stops it before
 * anything changes. The staging directory is removed however the steps end.
 */
async function runService(ops: AdeOps, id: string, def: ServiceAdeDef, svc: ServiceAde, version: Version | null, supervisor: Supervisor): Promise<void> {
  const out = await ops.run(id, stageScript(def, svc, version, supervisor));
  const failed = markedLine(out, PROBE_FAILED_MARK);
  if (failed !== null) throw new Error(`${def.label}'s idle check could not run on this machine, so nothing was changed: ${failed || "no reason given"}`);
  const busy = markedLine(out, BUSY_MARK);
  if (busy !== null) {
    const reason = Verdict.safeParse(safeJson(busy)).data?.reason;
    throw new AdeBusyError(`${def.label} is busy on this machine${reason ? ` (${reason})` : ""}. Try again when the agent is idle.`);
  }
  const staged = readStaged(out);
  if (staged === null) throw new Error(`${def.label}'s service step printed no result`);
  try {
    await ops.runAsRoot(id, rootScript(def, svc, version, supervisor, staged));
    await ops.run(id, startScript(def, svc, supervisor, staged));
  } finally {
    await ops.run(id, `rm -rf ${quote(staged.dir)}`).catch(() => undefined);
  }
}

async function server(ops: AdeOps, id: string, def: ServiceAdeDef, svc: ServiceAde, supervisor: Supervisor) {
  return readServer(await ops.run(id, versionScript(def, svc, supervisor)));
}

/** The provider's port publish. Refuses a provider that cannot publish one, by its name, before a flow changes anything on the machine. */
function portPublisher({ ops, provider, def }: { ops: AdeOps; provider: string; def: ServiceAdeDef }): NonNullable<AdeOps["publishPort"]> {
  if (!ops.publishPort) throw new Error(`${provider} cannot publish a port, so ${def.label} cannot be paired there`);
  return ops.publishPort;
}

/**
 * A relay the desktop app pairs through instead of the published URL. `takes`: whether the desktop version uses it. `pairing`: the command
 * that prints the sandbox's pairing credential. `start`: starts the sandbox's relay for `upstream`, and returns the address the desktop app
 * pairs with and the code it trades there.
 */
export interface RelayFlow {
  takes(desktop: Version): boolean;
  pairing(svc: ServiceAde): string;
  start(sandbox: string, upstream: string, ops: RelayOps): Promise<{ url: string; code: string }>;
}

/** The relay flow a pairing uses, from the ADE's relay and the hub the server holds for it. Absent when the ADE has no relay. */
export function relayFlowOf(def: ServiceAdeDef, cfg: Config, hub: AdeRelay | undefined): RelayFlow | undefined {
  if (!def.relay || !hub) return undefined;
  const relay = def.relay;
  return {
    takes: (desktop) => hub.takes(desktop),
    pairing: (svc) => relay.pairing(svc, cfg),
    start: (sandbox, upstream, ops) => hub.start(sandbox, upstream, ops),
  };
}

/**
 * Restores a machine's relay for one service ADE after the server restarted: on its saved port, released and from its saved cache, so
 * T3 Code's connection carries over (RelayHub.restore). Sends nothing to the sandbox. Resolves to null when nothing was saved for it.
 */
export async function restoreRelay(input: { ops: AdeOps; id: string; def: ServiceAdeDef; cfg: Config; hub: AdeRelay; provider: { activityProbeDir?(cfg: Config): string }; label: string }): Promise<unknown> {
  const { ops, id, def, cfg, hub, provider, label } = input;
  const relay = def.relay;
  if (!relay) return null;
  const svc = { ...serviceSettings(def, cfg, provider), pairLabel: label };
  return hub.restore(id, {
    resume: () => ops.resume(id),
    pair: () => ops.run(id, [...identityLines(def), relay.pairing(svc, cfg)].join("\n")),
  });
}

export interface FlowInput {
  ops: AdeOps;
  provider: string;
  supervisor: Supervisor;
  id: string;
  def: ServiceAdeDef;
  svc: ServiceAde;
  desktop: Version;
  relay?: RelayFlow;
}

/**
 * Pairs the desktop app with the machine's published port. The link is returned, never stored. It starts the service when it is not running,
 * and changes the service only for a DPoP pairing whose setup is stale (then only when idle). Refuses a provider that cannot publish a port.
 */
export async function pairService(input: FlowInput): Promise<string> {
  const { ops, id, def, svc, desktop, supervisor } = input;
  const publish = portPublisher(input);
  await ops.resume(id);
  const current = await server(ops, id, def, svc, supervisor);
  if (current.version === null) throw new Error(`${def.label} is not installed on this machine: install it first`);
  // DPoP proofs are checked against the URL the server sees, which the setup's preload repairs (src/ades/t3/index.ts). Such a pairing needs the current setup.
  const stale = def.dpop?.(desktop, current.version) === true && current.setup !== setupId(def, svc);
  if (stale || !current.running) await runService(ops, id, def, svc, null, supervisor);
  const { url } = await publish(id, svc.port);
  await ops.run(id, publicUrlScript(def, url));
  // A fresh install or a fresh port: the server and the proxy can take a moment, and the desktop app fails if the link comes too early.
  if (def.publicReady !== undefined) await ops.awaitReachable?.(`${url.replace(/\/+$/, "")}${def.publicReady}`);
  const relay = input.relay;
  if (relay?.takes(desktop)) {
    const local = await relay.start(id, url, {
      resume: () => ops.resume(id),
      pair: () => ops.run(id, [...identityLines(def), relay.pairing(svc)].join("\n")),
    });
    return def.link(local.url, local.code);
  }
  const code = def.parseCode(await ops.run(id, [...identityLines(def), def.pairing(svc)].join("\n")));
  if (code === null) throw new Error(`${def.label} did not print a pairing code`);
  return def.link(url, code);
}

/** How long an install may take, and how often its exit status is read (timeouts.installMinutes, timeouts.sandboxPollMs). */
export interface InstallWait {
  timeoutMs: number;
  pollMs: number;
}

/**
 * Runs the install step in the background and waits for its exit status. A provider call is bounded (timeouts.providerCallSeconds), and a
 * download of a release can take longer than that, so the step runs detached with its output in a log beside the prefix, and its exit
 * status is read back with short calls until it is there.
 */
async function runInstall(ops: AdeOps, id: string, def: ServiceAdeDef, svc: ServiceAde, version: Version, wait: InstallWait): Promise<void> {
  const base = `${svc.prefix}/.install-${version}`;
  const status = quote(`${base}.status`);
  const log = quote(`${base}.log`);
  // The prefix is made first: the shell opens the log's redirect before the install script runs, so a prefix that does not exist yet
  // (a fresh machine) would stop the install before it starts, with nothing written back.
  await ops.runAsRoot(
    id,
    `mkdir -p ${quote(svc.prefix)}; rm -f ${status}; setsid sh -c ${quote(`(${installScript(def, svc, version)}); echo $? > ${status}`)} </dev/null >${log} 2>&1 &`,
  );
  const exit = await waitFor(`the install of ${def.label} ${version}`, async () => {
    const out = (await ops.run(id, `cat ${status} 2>/dev/null || true`)).trim();
    return out === "" ? undefined : out;
  }, wait);
  if (exit !== "0") {
    const tail = (await ops.run(id, `tail -n 20 ${log} 2>/dev/null || true`)).trim();
    throw new Error(`the install of ${def.label} ${version} failed (exit ${exit})${tail === "" ? "" : `: ${tail}`}`);
  }
}

/**
 * Installs the desktop app's version of the ADE on the machine, then pairs. A server newer than the desktop app is not downgraded: only the
 * pairing runs. Idempotent: an install of the version that is already there changes nothing.
 */
export async function installService(input: FlowInput & { wait: InstallWait }): Promise<string> {
  const { ops, id, def, svc, desktop, supervisor, wait } = input;
  portPublisher(input); // refused before anything is installed, not after
  await ops.resume(id);
  const current = await server(ops, id, def, svc, supervisor);
  const newer = current.version !== null && compareVersions(current.version, desktop) > 0;
  if (!newer) {
    await runInstall(ops, id, def, svc, desktop, wait);
    await runService(ops, id, def, svc, desktop, supervisor);
  }
  return pairService(input);
}
