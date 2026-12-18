import assert from "node:assert/strict";
import { test } from "node:test";
import { Config } from "../config.ts";
import { AGENTBASE_PROBE_DIR, AdeBusyError, BUSY_MARK, PROBE_FAILED_MARK, compareVersions, installService, installScript, pairService, parseVersion, readServer, readStaged, rootScript, serviceSettings, ServiceAdeSettingsSchema, setupId, stageScript, STAGED_MARK, startScript, Version, type AdeOps, type ServiceAde, type ServiceAdeDef, type Staged } from "./core.ts";
import { asRoot, quote } from "../sandbox/adapter.ts";
import type { RelayFlow } from "./core.ts";

const V = (v: string) => Version.parse(v);
/** The defaults the demo starts from: T3 Code's own numbers, which is the shape the flows were written for. */
const DEFAULTS = { prefix: "/opt/t3", bin: "/usr/local/bin/t3", port: 3774, releases: "https://github.com/pingdotgg/t3code/releases/download" };
const svc: ServiceAde = { ...ServiceAdeSettingsSchema.parse(DEFAULTS), unit: "agentbase-demo", probeDir: AGENTBASE_PROBE_DIR };

/** A definition with a fixed link and code, for the flows. */
const def: ServiceAdeDef = {
  kind: "pair",
  name: "demo",
  label: "Demo",
  removeFrom: "Settings",
  defaults: DEFAULTS,
  scheme: "demo",
  arches: ["x64"],
  artifact: (v, arch) => `demo-${v}-${arch}.tar.gz`,
  binary: "demo",
  ready: "userdata/server-runtime.json",
  probe: 'console.log(JSON.stringify({ busy: false, reason: "idle" }))\n',
  probeRuntime: "node",
  launch: (s) => `demo serve --port ${s.port} "$base"`,
  pairing: () => "demo pair",
  parseCode: (out) => out.split("\n").find((l) => l.startsWith("Token:"))?.slice(6).trim() ?? null,
  link: (url, code) => `demo://pair?url=${encodeURIComponent(url)}&code=${code}`,
  desktopVersion: async () => V("0.1.12"),
};

/** What a stage step decided, for the script tests. */
const staged = (o: Partial<Staged> = {}): Staged => ({ dir: "/tmp/tmp.AbC123", relink: true, changed: true, running: false, first: true, ...o });

/**
 * A fake sandbox. Its `--version` answer is `installed` until an install runs; then it names the version installed. `pairing` is what the
 * pairing command prints. The stage step reports `staged` (the running flag from `running`). Every command is recorded, the user's in `ran`
 * and the root ones in `root`, so a test can say what ran and as whom.
 */
const INSTALL_WAIT = { timeoutMs: 1000, pollMs: 1 };

function fake(opts: { installed?: string; setup?: string; publish?: boolean; pairing?: string; running?: boolean; changed?: boolean } = {}) {
  const ran: string[] = [];
  const root: string[] = [];
  let installed = opts.installed ?? "";
  const ops: AdeOps = {
    resume: async () => undefined,
    run: async (_id, command) => {
      ran.push(command);
      if (command.includes("--version")) return installed === "" ? "" : `${installed}\n${opts.running ? "running\n" : ""}setup ${opts.setup ?? "none"}\n`;
      if (command.includes("demo pair")) return opts.pairing ?? "Token: ABC123\n";
      if (command.includes(".status")) return "0\n";
      if (command.includes(STAGED_MARK)) return `${STAGED_MARK} /tmp/tmp.AbC123 1 ${opts.changed === false ? 0 : 1} ${opts.running ? 1 : 0} 0\n`;
      return "";
    },
    runAsRoot: async (_id, command) => {
      root.push(command);
      if (command.includes("sha256sum -c")) installed = "demo v0.1.12";
      return "";
    },
    ...(opts.publish !== false && { publishPort: async (_id: string, port: number) => ({ url: `https://${port}-x.example.test`, port }) }),
  };
  return { ops, ran, root };
}

test("versions compare as semver, with a release newer than its pre-release", () => {
  assert.equal(compareVersions(V("0.1.12"), V("0.1.11")), 1);
  assert.equal(compareVersions(V("0.1.11"), V("0.1.11")), 0);
  assert.equal(compareVersions(V("0.1.11-nightly.20261119.4918"), V("0.1.11-nightly.20261118.4903")), 1);
  assert.equal(compareVersions(V("0.1.11"), V("0.1.11-nightly.20261118.4903")), 1);
  assert.equal(compareVersions(V("0.1.11-alpha"), V("0.1.11-2")), 1, "a text identifier sorts after a number");
});

test("a version must have semver's shape and only shell-safe characters", () => {
  assert.equal(Version.safeParse("0.1.12").success, true);
  assert.equal(Version.safeParse("0.1.11-nightly.20261118.4903").success, true);
  assert.equal(Version.safeParse("0.1").success, false);
  assert.equal(Version.safeParse("0.1.12; rm -rf /").success, false);
  assert.equal(Version.safeParse("").success, false);
});

test("the version a --version output names is found, with or without its v", () => {
  assert.equal(parseVersion("t3 v0.1.10\n"), "0.1.10");
  assert.equal(parseVersion("t3 v0.1.11-nightly.20261119.4918"), "0.1.11-nightly.20261119.4918");
  assert.equal(parseVersion("garbage"), null);
});

test("readServer reads the version and the setup id from the version script's output", () => {
  assert.deepEqual(readServer("t3 v0.1.12\nrunning\nsetup abc123\n"), { version: "0.1.12", running: true, setup: "abc123" });
  assert.deepEqual(readServer(""), { version: null, running: false, setup: null });
});

test("the install step downloads the artifact, checks it, and unpacks it under the prefix", () => {
  const s = installScript(def, svc, V("0.1.12"));
  for (const want of [
    "v=0.1.12",
    `${svc.prefix}/$v/demo`,
    "x86_64|amd64) file='demo-0.1.12-x64.tar.gz'",
    `https://github.com/pingdotgg/t3code/releases/download/v0.1.12/$file`,
    "SHA256SUMS",
    "sha256sum -c",
    `-C "${svc.prefix}/$v" --strip-components=1`,
  ]) assert.ok(s.includes(want), `missing ${want}`);
});

test("the install step picks the build for the sandbox's architecture, refuses one it has none for, and reads the named checksum list", () => {
  const multi: ServiceAdeDef = { ...def, arches: ["x64", "arm64"], artifact: (_v, arch) => `demo-linux-${arch}.tar.gz`, checksums: "demo-sums.txt" };
  const s = installScript(multi, svc, V("0.1.12"));
  assert.ok(s.includes("x86_64|amd64) file='demo-linux-x64.tar.gz'"));
  assert.ok(s.includes("aarch64|arm64) file='demo-linux-arm64.tar.gz'"));
  assert.ok(s.includes("has no build for this machine's architecture ($machine): it has x64, arm64"));
  assert.ok(s.includes('"$tmp/demo-sums.txt" "https://github.com/pingdotgg/t3code/releases/download/v0.1.12/demo-sums.txt"'));
  assert.ok(!s.includes("SHA256SUMS"), "a named checksum list replaces the default one");
  assert.ok(!installScript(def, svc, V("0.1.12")).includes("aarch64"), "an ADE with only an x64 build refuses arm64");
});

test("the stage step waits for an idle ADE before it writes anything, and checks the link only with a version", () => {
  const withVersion = stageScript(def, svc, V("0.1.12"), "systemd");
  const refresh = stageScript(def, svc, null, "systemd");
  assert.ok(withVersion.includes(`readlink ${svc.bin}`));
  assert.ok(!refresh.includes("readlink"), "the refresh keeps the linked version");
  assert.ok(withVersion.includes(BUSY_MARK));
  const gate = withVersion.indexOf("busy=1");
  const write = withVersion.indexOf('cat > "$dir/start"');
  assert.ok(gate > 0 && gate < write, "the busy check comes before anything is written");
});

test("the root step installs the probe, links the version and drives systemd, and calls no sudo", () => {
  const s = rootScript(def, svc, V("0.1.12"), "systemd", staged());
  assert.ok(s.includes(`ln -sfn "${svc.prefix}/0.1.12/demo" ${svc.bin}`));
  assert.ok(s.includes(`install -m 0755 '/tmp/tmp.AbC123'/demo-probe ${svc.probeDir}/demo`));
  assert.ok(s.includes(`systemctl start ${svc.unit}`), "a first install starts the unit");
  assert.ok(rootScript(def, svc, V("0.1.12"), "systemd", staged({ first: false })).includes(`systemctl restart ${svc.unit}`));
  assert.ok(!rootScript(def, svc, null, "systemd", staged()).includes("ln -sfn"), "the refresh keeps the linked version");
  assert.ok(!rootScript(def, svc, V("0.1.12"), "systemd", staged({ relink: false })).includes("ln -sfn"), "a current link stays");
  for (const script of [s, rootScript(def, svc, V("0.1.12"), "process", staged()), installScript(def, svc, V("0.1.12"))]) {
    assert.ok(!/\bsudo\b/.test(script), "a root step runs as root, so a sandbox without sudo (Agent37) can run it");
  }
});

test("the stage step's result is read back, and a staging path with shell characters is refused", () => {
  assert.deepEqual(readStaged(`noise\n${STAGED_MARK} /tmp/tmp.AbC123 1 0 1 0\n`), { dir: "/tmp/tmp.AbC123", relink: true, changed: false, running: true, first: false });
  assert.equal(readStaged(`${STAGED_MARK} /tmp/x;rm 1 0 1 0`), null);
  assert.equal(readStaged(""), null);
});

test("a sandbox user who is neither root nor a sudoer gets a plain error from the root fallback, not sudo: not found", () => {
  const line = asRoot("touch /etc/x");
  assert.ok(line.startsWith(`if [ "$(id -u)" = 0 ]; then sh -c 'touch /etc/x'`));
  assert.ok(line.includes("sudo -n sh -c 'touch /etc/x'"));
  assert.match(line, /is not root and has no passwordless sudo/);
});

test("the setup id names the service's files, the port and the paths, and not the version", () => {
  const id = setupId(def, svc);
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(id, setupId(def, svc));
  assert.notEqual(id, setupId(def, { ...svc, port: svc.port + 1 }));
  assert.notEqual(id, setupId({ ...def, probe: "other\n" }, svc));
});

test("installing refuses a provider that cannot publish a port, before anything runs", async () => {
  const { ops, ran } = fake({ publish: false });
  await assert.rejects(installService({ ops, provider: "daytona", supervisor: "process", id: "s", def, svc, desktop: V("0.1.12"), wait: INSTALL_WAIT }), /daytona cannot publish a port/);
  assert.equal(ran.length, 0);
});

test("a fresh install runs the install and the service steps, the system ones as root, then pairs, and returns the link", async () => {
  const { ops, ran, root } = fake();
  const link = await installService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12"), wait: INSTALL_WAIT });
  assert.ok(root.some((c) => c.includes("curl -fsSL")), "the install runs as root");
  assert.ok(root.some((c) => c.includes("systemctl")), "systemd is driven as root");
  assert.ok(!ran.some((c) => /\bsudo\b/.test(c)), "nothing calls sudo");
  assert.ok(ran.some((c) => c.includes("rm -rf '/tmp/tmp.AbC123'")), "the staging directory is removed");
  assert.equal(link, `demo://pair?url=${encodeURIComponent(`https://${svc.port}-x.example.test`)}&code=ABC123`);
});

test("the install makes its prefix before it opens the log under it, so a fresh machine still starts the install", async () => {
  const { ops, root } = fake();
  await installService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12"), wait: INSTALL_WAIT });
  const launch = root.find((c) => c.includes(".install-0.1.12.log") && c.includes("setsid"));
  assert.ok(launch, "the background install is started");
  const made = launch.indexOf(`mkdir -p ${quote(svc.prefix)}`);
  assert.ok(made >= 0, "the prefix is created");
  const redirect = launch.indexOf(`>${quote(`${svc.prefix}/.install-0.1.12.log`)}`);
  assert.ok(redirect > made, "the prefix exists before the log redirect opens a file under it");
});

test("a server newer than the desktop app is only paired, never downgraded", async () => {
  const { ops, ran, root } = fake({ installed: "demo v0.1.13", running: true, setup: setupId(def, svc) });
  await installService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12"), wait: INSTALL_WAIT });
  assert.equal(root.length, 0, "no download and no system change");
  assert.ok(!ran.some((c) => c.includes(STAGED_MARK)), "no service step");
});

test("pairing without an installed ADE says to install it first", async () => {
  const { ops } = fake();
  await assert.rejects(pairService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12") }), /install it first/);
});

test("a busy ADE stops the install with a message that asks to try again, before any system change", async () => {
  const { ops, root } = fake({ installed: "demo v0.1.10" });
  const busy: AdeOps = { ...ops, run: async (id, c) => (c.includes("answer=$(") ? `${BUSY_MARK}: {"busy":true,"reason":"1 run active (running)"}\n` : ops.run(id, c)) };
  await assert.rejects(
    installService({ ops: busy, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12"), wait: INSTALL_WAIT }),
    (e: unknown) => e instanceof AdeBusyError && (e as Error).message === "Demo is busy on this machine (1 run active (running)). Try again when the agent is idle.",
  );
  assert.ok(!root.some((c) => c.includes("systemctl")), "the unit is left alone");
});

test("with DPoP and a stale setup, pairing first runs the service step without a version", async () => {
  const dpopDef: ServiceAdeDef = { ...def, dpop: (d, s) => compareVersions(d, V("0.1.11")) >= 0 && s !== null };
  const { ops, ran, root } = fake({ installed: "demo v0.1.12", setup: "old" });
  await pairService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def: dpopDef, svc, desktop: V("0.1.12") });
  assert.ok(root.some((c) => c.includes("systemctl restart")), "the refresh runs");
  assert.ok(![...ran, ...root].some((c) => c.includes("ln -sfn")), "no relink");
});

test("the process supervisor starts a loop in its own session, and never touches systemd", () => {
  const all = (supervisor: "process" | "systemd") =>
    [stageScript(def, svc, V("0.1.12"), supervisor), rootScript(def, svc, V("0.1.12"), supervisor, staged()), startScript(def, svc, supervisor, staged())].join("\n");
  assert.ok(startScript(def, svc, "process", staged()).includes('setsid sh "$dir/run"'));
  // The port is recorded when the loop starts, after the root step has linked the binary, not at staging (a connect waits on it).
  assert.ok(startScript(def, svc, "process", staged()).includes(`printf '%s\\n' ${svc.port} > "$dir/port"`), "a process sandbox records the port when its loop starts");
  assert.ok(!stageScript(def, svc, V("0.1.12"), "process").includes(`> "$dir/port"`), "staging does not record the port");
  assert.ok(!stageScript(def, svc, V("0.1.12"), "systemd").includes('> "$dir/port"'));
  assert.ok(!all("process").includes("systemctl"), "no systemd in a process sandbox");
  assert.ok(all("systemd").includes("systemctl"));
  assert.ok(!startScript(def, svc, "process", staged({ relink: false, changed: false, running: true })).includes("setsid"), "a running current loop is left alone");
});

test("pairing starts a stopped service, and leaves a running current one alone", async () => {
  const stopped = fake({ installed: "demo v0.1.12", setup: "x", running: false });
  await pairService({ ...{ ops: stopped.ops, provider: "e2b", supervisor: "process" as const, id: "s", def, svc, desktop: V("0.1.12") } });
  assert.ok(stopped.ran.some((c) => c.includes('setsid sh "$dir/run"')), "a stopped service is started");
  const current = setupId(def, svc);
  const up = fake({ installed: "demo v0.1.12", setup: current, running: true });
  await pairService({ ops: up.ops, provider: "e2b", supervisor: "process", id: "s", def, svc, desktop: V("0.1.12") });
  assert.ok(!up.ran.some((c) => c.includes("setsid")), "a running current service is not touched");
});

test("the launcher exports the preload's NODE_OPTIONS, for both supervisors, and the systemd unit does not carry it", () => {
  const withPreload: ServiceAdeDef = { ...def, preload: { file: "demo-preload.cjs", script: "", option: (p) => `--require=${p}` } };
  const line = 'export NODE_OPTIONS="--require=$HOME/.local/share/demo-agentbase/demo-preload.cjs"';
  for (const supervisor of ["process", "systemd"] as const) {
    const s = stageScript(withPreload, svc, V("0.1.12"), supervisor);
    assert.ok(s.includes(line), `${supervisor}: the launcher exports the preload`);
    assert.ok(!s.includes("Environment=NODE_OPTIONS"), `${supervisor}: no unit-only copy`);
  }
  assert.ok(!stageScript(def, svc, V("0.1.12"), "process").includes("NODE_OPTIONS"), "no preload, no export");
});

test("the launcher runs the startup script with the data directory before the preload and the server, and a failure does not stop it", () => {
  const withStartup: ServiceAdeDef = {
    ...def,
    startup: { file: "demo-start.cjs", script: "// demo start" },
    preload: { file: "p.cjs", script: "", option: (p) => `--require=${p}` },
  };
  const s = stageScript(withStartup, svc, V("0.1.12"), "process");
  const runLine = 'node "$HOME/.local/share/demo-agentbase/demo-start.cjs" "$base" || echo';
  const at = (text: string) => s.indexOf(text);
  assert.ok(at(runLine) > at('base="$HOME/.demo-agentbase/$identity"'), "it runs once $base is set");
  assert.ok(at(runLine) < at("export NODE_OPTIONS="), "before the preload is exported");
  assert.ok(at(runLine) < at("exec "), "before the server starts");
  assert.ok(s.includes("// demo start\n__STARTUP_EOF__"), "the script is staged");
  assert.ok(s.includes('mv -f "$dir/demo-start.cjs.new" "$dir/demo-start.cjs"'), "and put in place");
  assert.notEqual(setupId(withStartup, svc), setupId({ ...withStartup, startup: { file: "demo-start.cjs", script: "// other" } }, svc), "its text is part of the setup id");
  assert.ok(!stageScript(def, svc, V("0.1.12"), "process").includes("STARTUP_EOF"), "no startup script, nothing staged");
});

test("pairing records the published address before it makes the code, and the launcher names that file for the preload", async () => {
  const { ops, ran } = fake({ installed: "demo v0.1.12", setup: setupId(def, svc), running: true });
  await pairService({ ops, provider: "agent37", supervisor: "process", id: "s", def, svc, desktop: V("0.1.12") });
  const write = ran.findIndex((c) => c.includes(`'https://${svc.port}-x.example.test/' > "$dir/public-url".new`));
  const pair = ran.findIndex((c) => c.includes("demo pair"));
  assert.ok(write >= 0 && write < pair, "the address is written first");
  const withPreload: ServiceAdeDef = { ...def, preload: { file: "p.cjs", script: "", option: (p) => `--require=${p}` } };
  assert.ok(stageScript(withPreload, svc, V("0.1.12"), "process").includes('export AGENTBASE_PUBLIC_URL_FILE="$HOME/.local/share/demo-agentbase/public-url"'));
  assert.ok(!stageScript(def, svc, V("0.1.12"), "process").includes("AGENTBASE_PUBLIC_URL_FILE"), "no preload, no file to name");
});

test("a probe that cannot tell is an error with its own words, never taken for busy or idle, and nothing changes", async () => {
  const { ops, root } = fake({ installed: "demo v0.1.12", setup: "old", running: true });
  const broken: AdeOps = { ...ops, run: async (id, c) => (c.includes("answer=$(") ? `${PROBE_FAILED_MARK}: t3 probe: no machine id \n` : ops.run(id, c)) };
  await assert.rejects(
    installService({ ops: broken, provider: "agent37", supervisor: "process", id: "s", def, svc, desktop: V("0.1.12"), wait: INSTALL_WAIT }),
    (e: unknown) => !(e instanceof AdeBusyError) && /idle check could not run on this machine, so nothing was changed: t3 probe: no machine id$/.test((e as Error).message),
  );
  assert.equal(root.filter((c) => !c.includes("sha256sum")).length, 0, "no system change after the failed check");
});

test("the stage step runs the new probe with its runtime and the server's data directory, and keeps a failure apart from busy", () => {
  const s = stageScript(def, svc, V("0.1.12"), "process");
  assert.ok(s.includes('answer=$(AGENTBASE_BASE_DIR="$base" node "$new/demo-probe" 2>"$new/probe.err")'));
  assert.ok(!s.includes("python3"));
  assert.ok(s.indexOf(PROBE_FAILED_MARK) > 0 && s.indexOf(BUSY_MARK) > 0);
});

test("the service runs with the PATH the provider's exec gives the sandbox user, absolute entries only, so it finds the agent CLIs wherever the image put them", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "ade-path-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const printer: ServiceAdeDef = { ...def, launch: () => "printenv PATH" };
  const local = { ...svc, workdir: "$HOME/workspace", probeDir: join(home, "probe.d"), bin: join(home, "bin", "demo") };
  const env = { HOME: home, PATH: `/opt/agents/bin::.:relative/bin:${process.env.PATH}` };
  const out = execFileSync("/bin/sh", ["-c", stageScript(printer, local, null, "process")], { env, encoding: "utf8" });
  assert.match(out, new RegExp(`^${STAGED_MARK} `, "m"));
  const recorded = readFileSync(join(home, ".local/share/demo-agentbase/path"), "utf8").trim();
  assert.equal(recorded, `/opt/agents/bin:${process.env.PATH}`, "empty and relative entries are dropped");
  const seen = execFileSync("/bin/sh", [join(home, ".local/share/demo-agentbase/start")], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" }).trim();
  assert.equal(seen, `${home}/.local/bin:${recorded}:/usr/local/bin:/usr/bin:/bin`, "a systemd unit or a bare exec still gets the recorded PATH");

  // What the root and start steps leave behind, so the next stage step sees this setup in place.
  const { mkdirSync, copyFileSync, writeFileSync } = await import("node:fs");
  const stagedDir = out.match(new RegExp(`^${STAGED_MARK} (\\S+)`, "m"))![1]!;
  mkdirSync(local.probeDir, { recursive: true });
  copyFileSync(join(stagedDir, "demo-probe"), join(local.probeDir, "demo"));
  writeFileSync(join(home, ".local/share/demo-agentbase/setup"), `${setupId(printer, local)}\n`);
  rmSync(stagedDir, { recursive: true, force: true });
  const again = execFileSync("/bin/sh", ["-c", stageScript(printer, local, null, "process")], { env, encoding: "utf8" });
  assert.match(again, new RegExp(`^${STAGED_MARK} \\S+ 0 0 `, "m"), "the same PATH is no change");
  const moved = execFileSync("/bin/sh", ["-c", stageScript(printer, local, null, "process")], { env: { ...env, PATH: `/opt/other/bin:${process.env.PATH}` }, encoding: "utf8" });
  assert.match(moved, new RegExp(`^${STAGED_MARK} \\S+ 0 1 `, "m"), "a new PATH is a change, so the service restarts with it");
  for (const o of [again, moved]) rmSync(o.match(new RegExp(`^${STAGED_MARK} (\\S+)`, "m"))![1]!, { recursive: true, force: true });
});

test("a launcher from before the PATH record still starts with the fixed floor", () => {
  const s = stageScript(def, svc, null, "process");
  assert.ok(s.includes('PATH="$HOME/.local/bin${recorded:+:$recorded}:/usr/local/bin:/usr/bin:/bin"'));
});

test("the service's agents use their default homes, where agentbase keeps their logins, whatever the image's environment names", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "ade-homes-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const printer: ServiceAdeDef = { ...def, launch: () => 'echo "homes:${CLAUDE_CONFIG_DIR-unset}:${CODEX_HOME-unset}:${GROK_HOME-unset}"' };
  const local = { ...svc, workdir: "$HOME/workspace", probeDir: join(home, "probe.d"), bin: join(home, "bin", "demo") };
  const out = execFileSync("/bin/sh", ["-c", stageScript(printer, local, null, "process")], { env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8" });
  rmSync(out.match(new RegExp(`^${STAGED_MARK} (\\S+)`, "m"))![1]!, { recursive: true, force: true });
  const env = { HOME: home, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: "/elsewhere/claude", CODEX_HOME: "/elsewhere/codex", GROK_HOME: "/elsewhere/grok" };
  const seen = execFileSync("/bin/sh", [join(home, ".local/share/demo-agentbase/start")], { env, encoding: "utf8" }).trim();
  assert.equal(seen, "homes:unset:unset:unset");
});

test("a unit and probe directory left unset are agentbase's own, or the provider's activity directory", () => {
  const cfg = Config.parse({});
  const plain = serviceSettings(def, cfg, {});
  assert.equal(plain.unit, "agentbase-demo");
  assert.equal(plain.probeDir, AGENTBASE_PROBE_DIR);
  assert.equal(serviceSettings(def, cfg, { activityProbeDir: () => "/opt/guest/activity.d" }).probeDir, "/opt/guest/activity.d");
  const set = serviceSettings(def, Config.parse({ ades: { demo: { unit: "mine", probeDir: "/srv/probes" } } }), { activityProbeDir: () => "/opt/guest/activity.d" });
  assert.deepEqual([set.unit, set.probeDir], ["mine", "/srv/probes"]);
});

test("an install moves away from the unit and probe directory an older build used", () => {
  const old = { ...def, legacy: { units: ["demo-old"], probeDirs: ["/var/lib/old/activity.d"] } };
  const root = rootScript(old, svc, V("0.1.12"), "systemd", staged({ first: true }));
  const stop = root.indexOf("systemctl disable --now -q demo-old");
  assert.ok(stop > 0, "the old unit is stopped and disabled");
  assert.ok(root.includes("rm -f /etc/systemd/system/demo-old.service"));
  assert.ok(stop < root.indexOf(`systemctl start ${svc.unit}`), "before the new unit starts");
  assert.ok(root.includes("rm -f /var/lib/old/activity.d/demo"), "the probe leaves the old directory");
  assert.ok(stageScript(old, svc, V("0.1.12"), "systemd").includes("systemctl is-active -q demo-old"), "a running old unit counts as running, so a busy ADE is not moved");
  const same = { ...def, legacy: { units: [svc.unit], probeDirs: [svc.probeDir] } };
  assert.ok(!rootScript(same, svc, V("0.1.12"), "systemd", staged({ first: true })).includes("disable --now"), "a legacy name equal to the current one is left alone");
});

test("with a relay for this desktop version, pairing starts the relay and links the desktop app to its address, not the published URL", async () => {
  const f = fake({ installed: "demo v0.1.12" });
  const started: { sandbox: string; upstream: string }[] = [];
  const relay: RelayFlow = {
    takes: (desktop) => desktop === V("0.1.12"),
    pairing: () => "demo relay-pair",
    start: async (sandbox, upstream, ops) => {
      started.push({ sandbox, upstream });
      await ops.resume();
      await ops.pair();
      return { url: "http://127.0.0.1:37800", code: "LOCAL" };
    },
  };
  const link = await pairService({ ops: f.ops, provider: "demo", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12"), relay });
  assert.equal(link, "demo://pair?url=http%3A%2F%2F127.0.0.1%3A37800&code=LOCAL");
  assert.deepEqual(started, [{ sandbox: "s", upstream: "https://3774-x.example.test" }]);
  assert.ok(f.ran.some((c) => c.endsWith("demo relay-pair")), "the relay's pairing command runs in the sandbox");
  assert.equal(f.ran.some((c) => c.includes("demo pair")), false, "the published URL's pairing does not run");
});
