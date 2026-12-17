// The Orca idle probe, run as the service step runs it: `node probe.cjs` with AGENTBASE_BASE_DIR, against a fake of the CLI launcher orcad
// writes into its data directory (cli/bin/orca), which prints what `orca agent list --json` prints.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PROBE = fileURLToPath(new URL("./probe.cjs", import.meta.url));

function probe(env: Record<string, string>) {
  const r = spawnSync(process.execPath, [PROBE], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

/** A data directory with a server record for `pid` (none when null) and a CLI that prints `list` (an object, or raw text) and exits `status`. */
function base(pid: number | null, list: unknown, status = 0, script?: string) {
  const dir = mkdtempSync(join(tmpdir(), "orca-probe-"));
  if (pid !== null) writeFileSync(join(dir, "orca-runtime.json"), JSON.stringify({ runtimeId: "r", pid, startedAt: 1 }));
  mkdirSync(join(dir, "cli", "bin"), { recursive: true });
  const body = typeof list === "string" ? list : JSON.stringify({ id: "x", ok: true, result: list });
  writeFileSync(join(dir, "cli", "bin", "orca"), script ?? `#!/bin/sh\n[ "$*" = "agent list --json" ] || exit 9\ncat <<'J'\n${body}\nJ\nexit ${status}\n`);
  chmodSync(join(dir, "cli", "bin", "orca"), 0o755);
  return dir;
}

const agents = (...rows: Array<[string, number]>) => ({ agents: rows.map(([state, updatedAt]) => ({ state, updatedAt })), truncated: false });

test("busy while an agent works or the list was cut short; waiting, blocked and done are idle; the newest update is the counter", (t) => {
  const working = base(process.pid, agents(["working", 1700], ["done", 1900], ["waiting", 1500]));
  const idle = base(process.pid, agents(["waiting", 10], ["blocked", 30], ["done", 20]));
  const unknown = base(process.pid, agents(["thinking-hard", 5]));
  const cut = base(process.pid, { agents: [{ state: "done", updatedAt: 4 }], truncated: true });
  const empty = base(process.pid, agents());
  t.after(() => [working, idle, unknown, cut, empty].forEach((d) => rmSync(d, { recursive: true, force: true })));
  assert.deepEqual(probe({ AGENTBASE_BASE_DIR: working, HOME: "/nonexistent" }), { status: 0, out: '{"busy":true,"reason":"1 agent active (working)","seq":1900}', err: "" });
  assert.deepEqual(probe({ AGENTBASE_BASE_DIR: idle, HOME: "/nonexistent" }), { status: 0, out: '{"busy":false,"reason":"no active agents (3 idle)","seq":30}', err: "" });
  assert.equal(probe({ AGENTBASE_BASE_DIR: unknown, HOME: "/nonexistent" }).out, '{"busy":true,"reason":"1 agent active (thinking-hard)","seq":5}', "a state a later Orca adds is busy");
  assert.equal(probe({ AGENTBASE_BASE_DIR: cut, HOME: "/nonexistent" }).out, '{"busy":true,"reason":"orca listed only some agents","seq":4}');
  assert.equal(probe({ AGENTBASE_BASE_DIR: empty, HOME: "/nonexistent" }).out, '{"busy":false,"reason":"no active agents (0 idle)","seq":0}');
});

test("with no live server it is idle and asks nothing", (t) => {
  const gone = base(2 ** 22 + 12345, "never read", 0, "#!/bin/sh\nexit 7\n");
  const never = base(null, "never read", 0, "#!/bin/sh\nexit 7\n");
  t.after(() => [gone, never].forEach((d) => rmSync(d, { recursive: true, force: true })));
  assert.equal(probe({ AGENTBASE_BASE_DIR: gone, HOME: "/nonexistent" }).out, '{"busy":false,"reason":"no orca server"}');
  assert.equal(probe({ AGENTBASE_BASE_DIR: never, HOME: "/nonexistent" }).out, '{"busy":false,"reason":"no orca server"}');
});

test("a CLI that fails or prints no list is a failure with its words, never a verdict", (t) => {
  const fails = base(process.pid, "boom", 3);
  const garbage = base(process.pid, "not json");
  const shape = base(process.pid, { nothing: true });
  t.after(() => [fails, garbage, shape].forEach((d) => rmSync(d, { recursive: true, force: true })));
  const f = probe({ AGENTBASE_BASE_DIR: fails, HOME: "/nonexistent" });
  assert.equal(f.status, 1);
  assert.equal(f.out, "");
  assert.match(f.err, /^orca probe: orca agent list exited with 3/);
  assert.equal(probe({ AGENTBASE_BASE_DIR: garbage, HOME: "/nonexistent" }).status, 1);
  assert.match(probe({ AGENTBASE_BASE_DIR: shape, HOME: "/nonexistent" }).err, /printed no agents/);
});

test("without AGENTBASE_BASE_DIR it finds the launcher's data directory under HOME", (t) => {
  const home = mkdtempSync(join(tmpdir(), "orca-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const machine = spawnSync("cat", ["/etc/machine-id"], { encoding: "utf8" }).stdout.trim();
  const identity = /^[a-f0-9]+$/.test(machine) ? machine : "0123abcd";
  if (identity !== machine) {
    mkdirSync(join(home, ".local", "share", "orca-agentbase"), { recursive: true });
    writeFileSync(join(home, ".local", "share", "orca-agentbase", "identity"), identity);
  }
  mkdirSync(join(home, ".orca-agentbase", identity), { recursive: true });
  assert.equal(probe({ HOME: home }).out, '{"busy":false,"reason":"no orca server"}');
  const elsewhere = probe({ HOME: join(home, "none") });
  // With a machine id the directory is named by it and holds no server; without one there is no identity to name it by.
  if (identity === machine) assert.equal(elsewhere.out, '{"busy":false,"reason":"no orca server"}');
  else assert.match(elsewhere.err, /the Orca server was never started here/);
});
