#!/usr/bin/env node
// Adds to T3 Code the agents it does not drive by itself, as T3 providers, so they show in T3 once the machine is paired. The launcher
// (src/ades/core.ts) runs it with T3's data directory before it starts `t3 serve`, so T3 is not running and nothing else writes its settings.
//
// Today that is the Grok CLI: T3's own Grok Build provider is a different sign-in (its SDK's), and the Grok CLI's login, which agentbase
// keeps in ~/.grok (src/ades/logins.ts), signs nothing in there. T3 runs any ACP agent as a local command, and the Grok CLI is one
// (`grok agent stdio`), so it is added as that, under its own id.
//
// Each provider is added once per data directory: the ids added are recorded beside the settings, so one the person removed in T3 stays
// removed. A provider is added only when its command is on PATH in a version that runs as an ACP agent, and no provider in the settings
// already runs that command. A settings file
// that is not plain JSON (T3 reads JSON with comments) is left as it is. The file is replaced by a rename, 0600, as T3 keeps it.
// It exits 0 and prints nothing when there is nothing to do; on a failure it says why on stderr and exits 1, and the launcher starts T3 anyway.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

/**
 * The providers to add, by T3 provider instance id. `command` is the executable that must be on PATH, and `since` the first major version
 * of it that runs as an ACP agent: an older one (`<command> --version` prints `<name> X.Y.Z ...`) is not added until it is updated.
 */
const PROVIDERS = [
  {
    id: "agentbase-grok",
    command: "grok",
    // Grok's unified CLI (2.x) has `grok agent stdio`; the 1.x CLI an older agentbase image installed does not.
    since: 2,
    instance: {
      driver: "acpRegistry",
      displayName: "Grok CLI",
      enabled: true,
      config: { source: "local", commandPath: "grok", commandArgs: ["agent", "stdio"] },
    },
  },
];

/** The file, beside T3's settings, that lists the ids this script has added. */
const RECORD = ".agentbase-providers.json";

/** True when `command` is an executable file in a PATH directory. */
function onPath(command, envPath) {
  for (const dir of (envPath || "").split(":")) {
    if (!dir.startsWith("/")) continue;
    try {
      fs.accessSync(path.join(dir, command), fs.constants.X_OK);
      if (fs.statSync(path.join(dir, command)).isFile()) return true;
    } catch {
      // not here
    }
  }
  return false;
}

/** The major version `<command> --version` prints, or null when it does not answer in time or prints none. */
function majorVersion(command) {
  const r = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
  const match = r.status === 0 ? /^\S+\s+v?(\d+)\./.exec(r.stdout || "") : null;
  return match ? Number(match[1]) : null;
}

/** True when some provider in the settings already runs `command` as a local ACP agent. */
function runsCommand(instances, command) {
  return Object.values(instances).some((instance) => {
    const config = instance && typeof instance === "object" ? instance.config : null;
    const commandPath = config && typeof config === "object" ? config.commandPath : null;
    return typeof commandPath === "string" && path.basename(commandPath.trim()) === command;
  });
}

function readJson(file, fallback) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: true, value: fallback };
    throw err;
  }
  if (text.trim() === "") return { ok: true, value: fallback };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

function writeJson(file, value) {
  const tmp = `${file}.agentbase-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function main() {
  const base = process.argv[2];
  if (!base) throw new Error("usage: providers.cjs <T3 data directory>");
  const userdata = path.join(base, "userdata");
  const settingsFile = path.join(userdata, "settings.json");
  const recordFile = path.join(userdata, RECORD);

  const record = readJson(recordFile, { added: [] });
  const added = new Set(record.ok && Array.isArray(record.value.added) ? record.value.added.filter((id) => typeof id === "string") : []);
  const due = PROVIDERS.filter((p) => !added.has(p.id) && onPath(p.command, process.env.PATH) && (majorVersion(p.command) ?? -1) >= p.since);
  if (due.length === 0) return;

  const settings = readJson(settingsFile, {});
  if (!settings.ok || settings.value === null || typeof settings.value !== "object" || Array.isArray(settings.value)) {
    throw new Error(`${settingsFile} is not a plain JSON object; T3's providers were left as they are`);
  }
  const current = settings.value.providerInstances;
  if (current !== undefined && (current === null || typeof current !== "object" || Array.isArray(current))) {
    throw new Error(`${settingsFile} has providerInstances that are not an object; T3's providers were left as they are`);
  }
  const instances = { ...(current || {}) };
  let changed = false;
  for (const p of due) {
    // A provider the person set up under this id, or one that already runs the command, is theirs: it is recorded and left alone.
    if (!Object.hasOwn(instances, p.id) && !runsCommand(instances, p.command)) {
      instances[p.id] = p.instance;
      changed = true;
    }
    added.add(p.id);
  }
  fs.mkdirSync(userdata, { recursive: true, mode: 0o700 });
  if (changed) writeJson(settingsFile, { ...settings.value, providerInstances: instances });
  writeJson(recordFile, { added: [...added].sort() });
}

try {
  main();
} catch (err) {
  process.stderr.write(`agentbase: T3 providers not added: ${err && err.message ? err.message : String(err)}\n`);
  process.exit(1);
}
