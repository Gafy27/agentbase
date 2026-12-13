// The sandbox login. The shell commands are run for real, in a throwaway HOME, to check the file's contents and mode.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverSubscription, NATIVE_DIR, parseCredentials, readBackSubscription } from "./native.ts";

const creds = {
  claudeAiOauth: { accessToken: "sk-ant-oat01-access", refreshToken: "sk-ant-ort01-refresh", expiresAt: 1_900_000_000_000, scopes: ["user:inference"] },
};

function sh(command: string, home: string): string {
  return execFileSync("sh", ["-c", command], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
}

test("a delivered login is written 0600 and reads back unchanged (native login model)", () => {
  const home = mkdtempSync(join(tmpdir(), "native-"));
  sh(deliverSubscription(parseCredentials(JSON.stringify(creds)), NATIVE_DIR), home);
  const path = join(home, ".agentbase/native/claude/.credentials.json");
  assert.equal(statSync(path).mode & 0o777, 0o600, "the file is owner-only");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), creds);
  assert.deepEqual(JSON.parse(sh(readBackSubscription(NATIVE_DIR), home)), creds, "read back exactly what was written");
});

test("reading back a sandbox with no login gives nothing, not an error", () => {
  const home = mkdtempSync(join(tmpdir(), "native-"));
  assert.equal(sh(readBackSubscription(NATIVE_DIR), home), "");
});

test("a file that is not a Claude Code login is refused", () => {
  assert.throws(() => parseCredentials("not json"));
  assert.throws(() => parseCredentials(JSON.stringify({ claudeAiOauth: { accessToken: "a", expiresAt: 1 } })), "a login without a refresh token is refused");
});
