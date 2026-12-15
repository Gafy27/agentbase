#!/usr/bin/env node
// The idle probe for T3 Code. It prints one JSON line, {"busy": bool, "reason": "...", "seq": <last orchestration event>}, and exits 0;
// on any failure it says why on stderr and exits 1. Two callers run it as the sandbox user:
// - agentbase's service step (src/ades/core.ts), before it changes a running T3, with AGENTBASE_BASE_DIR set to the server's data
//   directory. A failed probe stops the change there, with this probe's message; it is never taken for idle or busy.
// - InstaBox's guest agent, from the probe directory, for its idle-suspend contract (5 s timeout). It sets no variable, so the data
//   directory is found the way the launcher finds it: ~/.t3-agentbase/<identity>, the identity being /etc/machine-id when that is
//   lowercase hex, else the one the launcher kept in ~/.local/share/t3-agentbase/identity.
// It is Node, not Python: Node is on every agentbase image (the recipe is built on it), and Python is not.
//
// It reads the T3 server's own database read-only instead of running `t3 thread list`: that command covers one project per call, takes
// over a second each, and leaves a revoked auth session row in the database on every call. If a later T3 changes the tables, the query
// fails, and the probe fails with SQLite's message.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// Runs in these statuses are done or wait on a person. "waiting" is idle: a run waiting on an approval or an answer keeps its place across
// a suspend, and counting it busy would keep a forgotten question's machine up forever. Every other status ("preparing", "queued",
// "starting", "running", and any new one) is busy.
const IDLE_STATUSES = ["completed", "waiting", "interrupted", "failed", "cancelled", "rolled_back"];

/** node:sqlite, which Node before 22.13 has only behind --experimental-sqlite: then the probe runs itself again with the flag. */
function sqlite() {
  // Node 22 marks node:sqlite experimental and says so on stderr at the first require. That line is noise in the probe's own error
  // output, so it alone is dropped; every other warning still goes to the default handlers.
  const handlers = process.listeners("warning");
  process.removeAllListeners("warning");
  process.on("warning", (w) => {
    if (w.name === "ExperimentalWarning" && /SQLite/.test(w.message)) return;
    for (const h of handlers) h(w);
  });
  try {
    return require("node:sqlite");
  } catch (err) {
    if (err.code !== "ERR_UNKNOWN_BUILTIN_MODULE" || process.execArgv.includes("--experimental-sqlite")) throw err;
    const again = spawnSync(process.execPath, ["--experimental-sqlite", "--no-warnings", __filename], { stdio: "inherit" });
    process.exit(again.status ?? 1);
  }
}

function say(busy, reason, seq) {
  console.log(JSON.stringify(seq === undefined ? { busy, reason } : { busy, reason, seq }));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function baseDir() {
  if (process.env.AGENTBASE_BASE_DIR) return process.env.AGENTBASE_BASE_DIR;
  const home = process.env.HOME;
  if (!home) throw new Error("HOME is not set");
  let identity = "";
  try {
    identity = fs.readFileSync("/etc/machine-id", "utf8").trim();
  } catch {
    // no machine id: the launcher kept one of its own
  }
  if (!/^[a-f0-9]+$/.test(identity)) {
    const kept = path.join(home, ".local", "share", "t3-agentbase", "identity");
    try {
      identity = fs.readFileSync(kept, "utf8").trim();
    } catch {
      throw new Error(`no machine id and no ${kept}: the T3 server was never started here`);
    }
  }
  return path.join(home, ".t3-agentbase", identity);
}

/** T3 writes server-runtime.json with its pid at every start. Without a live server, runs left "running" by a crash are not busy: T3 recovers them when it starts again. */
function serverRunning(userdata) {
  let pid;
  try {
    pid = Number(JSON.parse(fs.readFileSync(path.join(userdata, "server-runtime.json"), "utf8")).pid);
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function main() {
  const userdata = path.join(baseDir(), "userdata");
  const db = path.join(userdata, "statev2.sqlite");
  if (!fs.existsSync(db) || !serverRunning(userdata)) return say(false, "no t3 server");
  const { DatabaseSync } = sqlite();
  const con = new DatabaseSync(db, { readOnly: true });
  let busy, row;
  try {
    con.exec("PRAGMA busy_timeout = 2000");
    busy = con
      .prepare(
        "SELECT r.status AS status, count(*) AS n FROM orchestration_v2_projection_runs r" +
          " LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id" +
          ` WHERE r.status NOT IN (${IDLE_STATUSES.map(() => "?").join(",")}) AND t.deleted_at IS NULL` +
          " GROUP BY r.status ORDER BY r.status",
      )
      .all(...IDLE_STATUSES);
    // The shared event log's AUTOINCREMENT counter: every change appends an event, so a run that starts and ends between two readings
    // still changes it. Compaction deletes events, never this counter.
    row = con.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'").get();
  } finally {
    con.close();
  }
  const seq = row ? Number(row.seq) : 0;
  const n = busy.reduce((sum, r) => sum + Number(r.n), 0);
  if (n === 0) say(false, "no active runs", seq);
  else say(true, `${plural(n, "run")} active (${busy.map((r) => r.status).join(",")})`, seq);
}

try {
  main();
} catch (err) {
  console.error(`t3 probe: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
