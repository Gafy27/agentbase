// The sandbox login. The shell commands are run for real, in a throwaway HOME, to check the file's contents and mode.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { placeFile, readBackFile } from "../files.ts";
import { nativeDir } from "../paths.ts";
import { claudeCode } from "./index.ts";

const creds = {
  claudeAiOauth: { accessToken: "sk-ant-oat01-access", refreshToken: "sk-ant-ort01-refresh", expiresAt: 1_900_000_000_000, scopes: ["user:inference"] },
};
const text = JSON.stringify(creds);

function sh(command: string, home: string): string {
  return execFileSync("sh", ["-c", command], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8" });
}

test("a placed login is written 0600 and reads back unchanged (native login model)", () => {
  const home = mkdtempSync(join(tmpdir(), "native-"));
  const dir = nativeDir(claudeCode.dir);
  sh(placeFile(dir, claudeCode.login.file, text), home);
  const path = join(home, ".agentbase/native/claude/.credentials.json");
  assert.equal(statSync(path).mode & 0o777, 0o600, "the file is owner-only");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), creds);
  assert.equal(sh(readBackFile(dir, claudeCode.login.file), home), text, "read back exactly what was written");
});

test("reading back a sandbox with no login gives nothing, not an error", () => {
  const home = mkdtempSync(join(tmpdir(), "native-"));
  assert.equal(sh(readBackFile(nativeDir(claudeCode.dir), claudeCode.login.file), home), "");
});

test("a file that is not a Claude Code login is refused", () => {
  assert.throws(() => claudeCode.login.parse("not json"));
  assert.throws(() => claudeCode.login.parse(JSON.stringify({ notClaude: true })), "no claudeAiOauth");
  assert.throws(() => claudeCode.login.parse(JSON.stringify({ claudeAiOauth: { expiresAt: 1, refreshToken: "r" } })), "no access token");
  assert.throws(() => claudeCode.login.parse(JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "", expiresAt: 1 } })), "an empty refresh token string");
  assert.throws(() => claudeCode.login.parse(JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: { x: 1 } } })), "a refresh token that is an object");
  assert.throws(() => claudeCode.login.parse(JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: {} } })), "a refresh token that is an empty object");
});

test("a claude.ai login as Claude Code 2.1.354 writes it (null refreshToken, null expiresAt) is accepted", () => {
  const as2134 = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-access", refreshToken: null, expiresAt: null, scopes: ["user:inference"], subscriptionType: "pro" }, mcpOAuth: {} });
  assert.equal(claudeCode.login.tokenOf(as2134), "sk-ant-oat01-access");
  assert.doesNotThrow(() => claudeCode.login.parse(as2134));
});

test("a login with a refresh token and no expiry is accepted", () => {
  assert.equal(claudeCode.login.tokenOf(JSON.stringify({ claudeAiOauth: { accessToken: "a", refreshToken: "r" } })), "a");
});

test("a pasted Claude secret is a subscription token or an API key by its prefix, and nothing else", () => {
  assert.equal(claudeCode.login.kindOf("sk-ant-oat01-abc"), "subscription");
  assert.equal(claudeCode.login.kindOf("sk-ant-api03-abc"), "api-key");
  assert.equal(claudeCode.login.kindOf("sk-proj-abc"), null);
});
