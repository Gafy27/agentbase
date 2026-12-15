// The T3 startup script, run as the launcher runs it: `node providers.cjs <base>`, with a PATH that has (or lacks) a grok executable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./providers.cjs", import.meta.url));
const GROK = {
  driver: "acpRegistry",
  displayName: "Grok CLI",
  enabled: true,
  config: { source: "local", commandPath: "grok", commandArgs: ["agent", "stdio"] },
};

const fakeGrok = (bin: string, version: string) => {
  writeFileSync(join(bin, "grok"), `#!/bin/sh\necho "grok ${version} (abc123)"\n`);
  chmodSync(join(bin, "grok"), 0o755);
};

function setup(withGrok: boolean) {
  const root = mkdtempSync(join(tmpdir(), "t3-providers-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  if (withGrok) fakeGrok(bin, "2.0.21");
  const base = join(root, "base");
  return { base, bin, settings: join(base, "userdata", "settings.json"), record: join(base, "userdata", ".agentbase-providers.json") };
}

const run = (base: string, bin: string) => {
  // The fake grok is a shell script, so the PATH keeps the system's sh and echo after it.
  const r = spawnSync(process.execPath, [SCRIPT, base], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
  return { status: r.status, err: r.stderr.trim(), out: r.stdout.trim() };
};
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

test("adds the Grok CLI as a local ACP provider on a new T3, 0600, and records it", () => {
  const s = setup(true);
  assert.deepEqual(run(s.base, s.bin), { status: 0, err: "", out: "" });
  assert.deepEqual(read(s.settings), { providerInstances: { "agentbase-grok": GROK } });
  assert.equal(statSync(s.settings).mode & 0o777, 0o600);
  assert.deepEqual(read(s.record), { added: ["agentbase-grok"] });
});

test("keeps every other setting and provider as it is", () => {
  const s = setup(true);
  mkdirSync(join(s.base, "userdata"), { recursive: true });
  const other = { driver: "codex", enabled: true };
  writeFileSync(s.settings, JSON.stringify({ theme: "dark", providerInstances: { codex: other } }));
  assert.equal(run(s.base, s.bin).status, 0);
  assert.deepEqual(read(s.settings), { theme: "dark", providerInstances: { codex: other, "agentbase-grok": GROK } });
});

test("adds it once: a provider the person removed in T3 stays removed", () => {
  const s = setup(true);
  assert.equal(run(s.base, s.bin).status, 0);
  writeFileSync(s.settings, JSON.stringify({ providerInstances: {} }));
  assert.equal(run(s.base, s.bin).status, 0);
  assert.deepEqual(read(s.settings), { providerInstances: {} });
});

test("adds nothing while grok is not on PATH, and adds it once it is", () => {
  const s = setup(false);
  assert.equal(run(s.base, s.bin).status, 0);
  assert.equal(existsSync(s.settings), false);
  assert.equal(existsSync(s.record), false);
  fakeGrok(s.bin, "2.0.21");
  assert.equal(run(s.base, s.bin).status, 0);
  assert.deepEqual(read(s.settings).providerInstances["agentbase-grok"], GROK);
});

test("leaves a provider the person already runs grok with, or one under the same id, alone", () => {
  for (const instances of [
    { mine: { driver: "acpRegistry", config: { source: "local", commandPath: "/usr/local/bin/grok", commandArgs: ["agent", "stdio"] } } },
    { "agentbase-grok": { driver: "acpRegistry", displayName: "My Grok" } },
  ]) {
    const s = setup(true);
    mkdirSync(join(s.base, "userdata"), { recursive: true });
    writeFileSync(s.settings, JSON.stringify({ providerInstances: instances }));
    assert.equal(run(s.base, s.bin).status, 0);
    assert.deepEqual(read(s.settings), { providerInstances: instances });
    assert.deepEqual(read(s.record), { added: ["agentbase-grok"] });
  }
});

test("leaves a settings file it cannot read as plain JSON untouched, and says so", () => {
  const s = setup(true);
  mkdirSync(join(s.base, "userdata"), { recursive: true });
  const text = '{\n  // my settings\n  "theme": "dark"\n}\n';
  writeFileSync(s.settings, text);
  const r = run(s.base, s.bin);
  assert.equal(r.status, 1);
  assert.match(r.err, /^agentbase: T3 providers not added: .*not a plain JSON object/);
  assert.equal(readFileSync(s.settings, "utf8"), text);
  assert.equal(existsSync(s.record), false);
});

test("adds nothing for a grok older than the one that runs as an ACP agent, and adds it once grok is updated", () => {
  const s = setup(false);
  fakeGrok(s.bin, "1.0.112");
  assert.equal(run(s.base, s.bin).status, 0);
  assert.equal(existsSync(s.settings), false);
  fakeGrok(s.bin, "2.0.21");
  assert.equal(run(s.base, s.bin).status, 0);
  assert.deepEqual(read(s.settings).providerInstances["agentbase-grok"], GROK);
});
