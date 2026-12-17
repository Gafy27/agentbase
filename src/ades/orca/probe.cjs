#!/usr/bin/env node
// The idle probe for Orca. It prints one JSON line, {"busy": bool, "reason": "...", "seq": <newest agent update>}, and exits 0; on any
// failure it says why on stderr and exits 1. It runs as the sandbox user:
// - agentbase's service step and idle check (src/ades/core.ts, src/session/idle.ts), with AGENTBASE_BASE_DIR set to the server's data
//   directory (its ORCA_USER_DATA_PATH). A failed probe stops a change there, with this probe's message; it is never taken for idle or busy.
// - InstaBox's guest agent, from the probe directory, for its idle-suspend contract (5 s timeout). It sets no variable, so the data
//   directory is found the way the launcher finds it: ~/.orca-agentbase/<identity>, the identity being /etc/machine-id when that is
//   lowercase hex, else the one the launcher kept in ~/.local/share/orca-agentbase/identity.
//
// It asks the running server with the CLI launcher orcad writes into its data directory, `cli/bin/orca agent list --json` (about 0.2 s).
// The rules are InstaADE's Orca probe's (MIT, Copyright (c) 2026 InsForge; see NOTICE): an agent that is waiting, blocked or done is idle,
// since counting a forgotten question as busy would keep a machine up forever; "working", and any state a later Orca adds, is busy; a
// listing Orca cut short is busy, since an agent it left out may be working. updatedAt moves at every status change, so its newest value
// is the event counter: a turn that starts and ends between two readings still changes it.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const IDLE_STATES = ["waiting", "blocked", "done"];
/** Of the guest agent's 5 s, the CLI call gets 4. */
const CLI_TIMEOUT_MS = 4000;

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
    const kept = path.join(home, ".local", "share", "orca-agentbase", "identity");
    try {
      identity = fs.readFileSync(kept, "utf8").trim();
    } catch {
      throw new Error(`no machine id and no ${kept}: the Orca server was never started here`);
    }
  }
  return path.join(home, ".orca-agentbase", identity);
}

/** orcad writes orca-runtime.json with its pid at every start. A file left by a server that is gone names no live process. */
function serverRunning(base) {
  let pid;
  try {
    pid = Number(JSON.parse(fs.readFileSync(path.join(base, "orca-runtime.json"), "utf8")).pid);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
    throw err;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function main() {
  const base = baseDir();
  if (!serverRunning(base)) return say(false, "no orca server");
  const cli = path.join(base, "cli", "bin", "orca");
  const r = spawnSync(cli, ["agent", "list", "--json"], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    encoding: "utf8",
  });
  if (r.error) throw new Error(r.error.code === "ETIMEDOUT" ? `orca agent list took over ${CLI_TIMEOUT_MS} ms` : `orca agent list: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`orca agent list exited with ${r.status ?? r.signal}: ${r.stderr.trim().slice(-300)}`);
  const result = JSON.parse(r.stdout).result;
  if (!result || !Array.isArray(result.agents)) throw new Error("orca agent list printed no agents");
  let seq = 0;
  let idle = 0;
  const busy = [];
  for (const agent of result.agents) {
    if (IDLE_STATES.includes(agent.state)) idle++;
    else busy.push(String(agent.state));
    if (typeof agent.updatedAt === "number" && Number.isFinite(agent.updatedAt)) seq = Math.max(seq, Math.trunc(agent.updatedAt));
  }
  if (busy.length > 0) say(true, `${plural(busy.length, "agent")} active (${[...new Set(busy)].sort().join(",")})`, seq);
  else if (result.truncated) say(true, "orca listed only some agents", seq);
  else say(false, `no active agents (${idle} idle)`, seq);
}

try {
  main();
} catch (err) {
  console.error(`orca probe: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
