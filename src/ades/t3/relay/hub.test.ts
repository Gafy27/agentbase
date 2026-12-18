import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Config } from "../../../config.ts";
import { t3Relay } from "../settings.ts";
import { RelayHub } from "./index.ts";

const config = Config.parse({});
const settings = t3Relay(config);
const callMs = config.timeouts.providerCallSeconds * 1000;
const key = randomBytes(32);

function hubIn(dir: string, relay = settings) {
  return new RelayHub({ dir, settings: relay, callMs, key });
}

test("each sandbox is given its own port from the base, and a port is never given to another, even after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hub-"));
  try {
    const hub = hubIn(dir);
    assert.equal(await hub.portOf("sandbox-a"), settings.portBase);
    assert.equal(await hub.portOf("sandbox-b"), settings.portBase + 1);
    assert.equal(await hub.portOf("sandbox-a"), settings.portBase, "a sandbox keeps the port it was given");

    const restarted = hubIn(dir);
    assert.equal(await restarted.portOf("sandbox-c"), settings.portBase + 2, "after a restart, the next port is still new");
    assert.equal(await restarted.portOf("sandbox-b"), settings.portBase + 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a port list that cannot be read is an error, so no port in it is given out again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hub-"));
  try {
    writeFileSync(join(dir, "ports.json"), "{not json");
    await assert.rejects(hubIn(dir).portOf("sandbox-x"));
    assert.equal(readFileSync(join(dir, "ports.json"), "utf8"), "{not json", "the list is left as it was");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the relay serves every desktop version by default, only the tested ones when enabled is true, and not at all when it is false", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hub-"));
  try {
    assert.equal(hubIn(dir).takes("0.1.12"), true);
    const tested = t3Relay(Config.parse({ ades: { t3: { relay: { enabled: true } } } }));
    assert.equal(hubIn(dir, tested).takes("0.1.13"), true);
    assert.equal(hubIn(dir, tested).takes("0.1.16"), true);
    assert.equal(hubIn(dir, tested).takes("0.1.12"), false);
    const any = t3Relay(Config.parse({ ades: { t3: { relay: { enabled: "any" } } } }));
    assert.equal(hubIn(dir, any).takes("0.1.12"), true);
    const off = t3Relay(Config.parse({ ades: { t3: { relay: { enabled: false } } } }));
    assert.equal(hubIn(dir, off).takes("0.1.13"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
