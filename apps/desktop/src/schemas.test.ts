import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentEvent, ApiReply, ConnectionInfo, DesktopSettings, Machine, PtyData, Connector, SessionStarted } from "./schemas.ts";

test("a machine must name a known provider and a state the server reports", () => {
  const base = { name: "dev", provider: "e2b", state: "ready", kind: "sandbox" };
  assert.equal(Machine.parse(base).name, "dev");
  assert.throws(() => Machine.parse({ ...base, provider: "aws" }));
  assert.throws(() => Machine.parse({ ...base, state: "running" }));
});

test("an event the chat view reads parses; an unknown kind is refused", () => {
  assert.equal(AgentEvent.parse({ id: 4, kind: "text", text: "hi" }).kind, "text");
  assert.throws(() => AgentEvent.parse({ id: 5, kind: "mystery" }));
});

test("an api reply keeps any body, and its status must be a whole number", () => {
  assert.deepEqual(ApiReply.parse({ status: 200, body: [1] }), { status: 200, body: [1] });
  assert.throws(() => ApiReply.parse({ status: 200.5, body: null }));
});

test("the connection summary has no token field to leak", () => {
  const parsed = ConnectionInfo.parse({ url: "http://127.0.0.1:3000", configPath: "/h/.agentbase/config.json", tokenFound: true });
  assert.equal("token" in parsed, false);
  assert.throws(() => ConnectionInfo.parse({ url: "", configPath: "x", tokenFound: true }));
});

test("the settings file must name the agentbase repo", () => {
  assert.equal(DesktopSettings.parse({ agentbaseRepo: "/src/agentbase" }).agentbaseRepo, "/src/agentbase");
  assert.throws(() => DesktopSettings.parse({}));
});

test("pty bytes must be 0 to 255", () => {
  assert.throws(() => PtyData.parse({ id: 1, data: [256] }));
  assert.equal(PtyData.parse({ id: 1, data: [0, 255] }).data.length, 2);
});

test("a connector without connect kind is refused; a session id must be a string", () => {
  assert.throws(() => Connector.parse({ name: "github", connect: "oauth" }));
  assert.equal(SessionStarted.parse({ id: "abc" }).id, "abc");
});
