import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiReply, Connector, DesktopSettings, Machine, PtyData, Subscriptions } from "./schemas.ts";

test("a machine must name a known provider and a state the server reports", () => {
  const base = { name: "dev", provider: "e2b", state: "ready", kind: "sandbox" };
  assert.equal(Machine.parse(base).name, "dev");
  assert.throws(() => Machine.parse({ ...base, provider: "aws" }));
  assert.throws(() => Machine.parse({ ...base, state: "running" }));
});

test("an api reply keeps any body, and its status must be a whole number", () => {
  assert.deepEqual(ApiReply.parse({ status: 200, body: [1] }), { status: 200, body: [1] });
  assert.throws(() => ApiReply.parse({ status: 200.5, body: null }));
});

test("the settings file must name the agentbase repo", () => {
  assert.equal(DesktopSettings.parse({ agentbaseRepo: "/src/agentbase" }).agentbaseRepo, "/src/agentbase");
  assert.throws(() => DesktopSettings.parse({}));
});

test("pty bytes must be 0 to 255", () => {
  assert.throws(() => PtyData.parse({ id: 1, data: [256] }));
  assert.equal(PtyData.parse({ id: 1, data: [0, 255] }).data.length, 2);
});

test("a connector without connect kind is refused", () => {
  assert.throws(() => Connector.parse({ name: "github", connect: "oauth" }));
});

test("a login is listed by provider and expiry; a value in the reply is ignored, never kept", () => {
  const [login] = Subscriptions.parse([{ provider: "anthropic", expires_at: "2027-01-01T00:00:00.000Z", sealed: "secret" }]);
  assert.deepEqual(login, { provider: "anthropic", expires_at: "2027-01-01T00:00:00.000Z" });
});
