import assert from "node:assert/strict";
import { test } from "node:test";
import { Config, type ServiceAde } from "../config.ts";
import { AdeBusyError, BUSY_MARK, compareVersions, installService, installScript, pairService, parseVersion, readServer, serviceScript, setupId, Version, type AdeOps, type ServiceAdeDef } from "./core.ts";

const V = (v: string) => Version.parse(v);
const svc: ServiceAde = Config.parse({}).ades.t3;

/** A definition with a fixed link and code, for the flows. */
const def: ServiceAdeDef = {
  name: "demo",
  label: "Demo",
  removeFrom: "Settings",
  settings: (cfg) => cfg.ades.t3,
  artifact: (v) => `demo-${v}.tar.gz`,
  binary: "demo",
  ready: "userdata/server-runtime.json",
  probe: 'print(\'{"busy": false}\')\n',
  launch: (s) => `demo serve --port ${s.port} "$base"`,
  pairing: () => "demo pair",
  parseCode: (out) => out.split("\n").find((l) => l.startsWith("Token:"))?.slice(6).trim() ?? null,
  link: (url, code) => `demo://pair?url=${encodeURIComponent(url)}&code=${code}`,
  desktopVersion: async () => V("0.1.12"),
};

/**
 * A fake sandbox. Its `--version` answer is `installed` until an install runs; then it names the version installed. `pairing` is what the
 * pairing command prints. Every command is recorded, so a test can say what ran.
 */
function fake(opts: { installed?: string; setup?: string; publish?: boolean; pairing?: string; running?: boolean } = {}) {
  const ran: string[] = [];
  let installed = opts.installed ?? "";
  const ops: AdeOps = {
    resume: async () => undefined,
    run: async (_id, command) => {
      ran.push(command);
      if (command.includes("sha256sum -c")) installed = "demo v0.1.12";
      if (command.includes("--version")) return installed === "" ? "" : `${installed}\n${opts.running ? "running\n" : ""}setup ${opts.setup ?? "none"}\n`;
      if (command.includes("demo pair")) return opts.pairing ?? "Token: ABC123\n";
      return "";
    },
    ...(opts.publish !== false && { publishPort: async (_id: string, port: number) => ({ url: `https://${port}-x.example.test`, port }) }),
  };
  return { ops, ran };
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
    `https://github.com/pingdotgg/t3code/releases/download/v0.1.12/demo-0.1.12.tar.gz`,
    "SHA256SUMS",
    "sha256sum -c",
    `-C "${svc.prefix}/$v" --strip-components=1`,
  ]) assert.ok(s.includes(want), `missing ${want}`);
});

test("the service step waits for an idle ADE before it changes anything, and links only with a version", () => {
  const withVersion = serviceScript(def, svc, V("0.1.12"), "systemd");
  const refresh = serviceScript(def, svc, null, "systemd");
  assert.ok(withVersion.includes(`ln -sfn "${svc.prefix}/$v/demo" ${svc.bin}`));
  assert.ok(!refresh.includes("ln -sfn"), "the refresh keeps the linked version");
  assert.ok(withVersion.includes(BUSY_MARK));
  const gate = withVersion.indexOf("busy=1");
  const write = withVersion.indexOf('if [ "$busy" = 0 ]; then');
  assert.ok(gate > 0 && gate < write, "the busy check comes before anything is written");
  assert.ok(withVersion.includes(`sudo systemctl restart ${svc.unit}`));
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
  await assert.rejects(installService({ ops, provider: "daytona", supervisor: "process", id: "s", def, svc, desktop: V("0.1.12") }), /daytona cannot publish a port/);
  assert.equal(ran.length, 0);
});

test("a fresh install runs the install and the service step, then pairs, and returns the link", async () => {
  const { ops, ran } = fake();
  const link = await installService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12") });
  assert.ok(ran.some((c) => c.includes("curl -fsSL")));
  assert.ok(ran.some((c) => c.includes("systemctl")));
  assert.equal(link, `demo://pair?url=${encodeURIComponent(`https://${svc.port}-x.example.test`)}&code=ABC123`);
});

test("a server newer than the desktop app is only paired, never downgraded", async () => {
  const { ops, ran } = fake({ installed: "demo v0.1.13", running: true, setup: setupId(def, svc) });
  await installService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12") });
  assert.ok(!ran.some((c) => c.includes("curl -fsSL")), "no download");
  assert.ok(!ran.some((c) => c.includes("sudo install -m 0644")), "no service step");
});

test("pairing without an installed ADE says to install it first", async () => {
  const { ops } = fake();
  await assert.rejects(pairService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12") }), /install it first/);
});

test("a busy ADE stops the install with a message that asks to try again", async () => {
  const { ops } = fake({ installed: "demo v0.1.10" });
  const busy: AdeOps = { ...ops, run: async (id, c) => (c.includes("answer=$(") ? `${BUSY_MARK}\n` : ops.run(id, c)) };
  await assert.rejects(installService({ ops: busy, provider: "instabox", supervisor: "systemd", id: "s", def, svc, desktop: V("0.1.12") }), (e: unknown) => e instanceof AdeBusyError && /Try again when the agent is idle/.test((e as Error).message));
});

test("with DPoP and a stale setup, pairing first runs the service step without a version", async () => {
  const dpopDef: ServiceAdeDef = { ...def, dpop: (d, s) => compareVersions(d, V("0.1.11")) >= 0 && s !== null };
  const { ops, ran } = fake({ installed: "demo v0.1.12", setup: "old" });
  await pairService({ ops, provider: "instabox", supervisor: "systemd", id: "s", def: dpopDef, svc, desktop: V("0.1.12") });
  assert.ok(ran.some((c) => c.includes("systemctl restart")), "the refresh runs");
  assert.ok(!ran.some((c) => c.includes("ln -sfn")), "no relink");
});

test("the process supervisor starts a loop in its own session, and never touches systemd", () => {
  const s = serviceScript(def, svc, V("0.1.12"), "process");
  assert.ok(s.includes('setsid sh "$dir/run"'));
  assert.ok(!s.includes("systemctl"), "no systemd in a process sandbox");
  assert.ok(serviceScript(def, svc, V("0.1.12"), "systemd").includes("systemctl"));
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
    const s = serviceScript(withPreload, svc, V("0.1.12"), supervisor);
    assert.ok(s.includes(line), `${supervisor}: the launcher exports the preload`);
    assert.ok(!s.includes("Environment=NODE_OPTIONS"), `${supervisor}: no unit-only copy`);
  }
  assert.ok(!serviceScript(def, svc, V("0.1.12"), "process").includes("NODE_OPTIONS"), "no preload, no export");
});
