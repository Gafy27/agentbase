// The T3 idle probe, run as the service step runs it: `node probe.cjs` with AGENTBASE_BASE_DIR, against a real SQLite file in T3's layout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const PROBE = fileURLToPath(new URL("./probe.cjs", import.meta.url));

function probe(env: Record<string, string>) {
  const r = spawnSync(process.execPath, [PROBE], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

function base(runs: Array<[string, string | null]>, pid: number | null) {
  const dir = mkdtempSync(join(tmpdir(), "t3-probe-"));
  const userdata = join(dir, "userdata");
  mkdirSync(userdata);
  const db = new DatabaseSync(join(userdata, "statev2.sqlite"));
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id INTEGER PRIMARY KEY, thread_id TEXT, status TEXT);
    CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);
    INSERT INTO orchestration_events (body) VALUES ('a'), ('b'), ('c');`);
  runs.forEach(([status, deleted], i) => {
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)").run(`t${i}`, deleted);
    db.prepare("INSERT INTO orchestration_v2_projection_runs (thread_id, status) VALUES (?, ?)").run(`t${i}`, status);
  });
  db.close();
  if (pid !== null) writeFileSync(join(userdata, "server-runtime.json"), JSON.stringify({ pid }));
  return dir;
}

test("busy only while a live server has a run that is not done or waiting, with the reason and the event counter", (t) => {
  const busy = base([["running", null], ["completed", null], ["waiting", null], ["queued", "2026-01-01"]], process.pid);
  const idle = base([["completed", null], ["waiting", null], ["failed", null]], process.pid);
  const crashed = base([["running", null]], 2 ** 22 + 12345);
  const none = base([], null);
  t.after(() => [busy, idle, crashed, none].forEach((d) => rmSync(d, { recursive: true, force: true })));

  assert.deepEqual(probe({ AGENTBASE_BASE_DIR: busy, HOME: "/nonexistent" }), { status: 0, out: '{"busy":true,"reason":"1 run active (running)","seq":3}', err: "" });
  assert.deepEqual(probe({ AGENTBASE_BASE_DIR: idle, HOME: "/nonexistent" }), { status: 0, out: '{"busy":false,"reason":"no active runs","seq":3}', err: "" });
  assert.equal(probe({ AGENTBASE_BASE_DIR: crashed, HOME: "/nonexistent" }).out, '{"busy":false,"reason":"no t3 server"}');
  assert.equal(probe({ AGENTBASE_BASE_DIR: none, HOME: "/nonexistent" }).out, '{"busy":false,"reason":"no t3 server"}');
});

test("without AGENTBASE_BASE_DIR it finds the launcher's data directory under HOME", (t) => {
  const home = mkdtempSync(join(tmpdir(), "t3-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const kept = join(home, ".local", "share", "t3-agentbase");
  mkdirSync(kept, { recursive: true });
  writeFileSync(join(kept, "identity"), "abc123\n");
  const dir = base([["starting", null]], process.pid);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Lay the server's directory where the launcher puts it, for whichever identity this host gives.
  const r0 = probe({ HOME: home });
  const machine = /^[a-f0-9]+$/.test(spawnSync("cat", ["/etc/machine-id"], { encoding: "utf8" }).stdout.trim())
    ? spawnSync("cat", ["/etc/machine-id"], { encoding: "utf8" }).stdout.trim()
    : "abc123";
  assert.equal(r0.out, '{"busy":false,"reason":"no t3 server"}', "no server directory yet");
  mkdirSync(join(home, ".t3-agentbase"));
  spawnSync("cp", ["-r", dir, join(home, ".t3-agentbase", machine)]);
  assert.equal(probe({ HOME: home }).out, '{"busy":true,"reason":"1 run active (starting)","seq":3}');
});

test("a database it cannot read is a failure with SQLite's words, never a verdict", (t) => {
  const dir = base([], process.pid);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "userdata", "statev2.sqlite"), "not a database");
  const r = probe({ AGENTBASE_BASE_DIR: dir, HOME: "/nonexistent" });
  assert.equal(r.status, 1);
  assert.equal(r.out, "");
  assert.match(r.err, /^t3 probe: /);
});
