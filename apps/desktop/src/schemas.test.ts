import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiReply, Connector, DesktopSettings, Machine, PairingLink, PtyData, ServiceAdes, Subscriptions } from "./schemas.ts";

test("a connector is a git forge only when the server says so", () => {
  assert.equal(Connector.parse({ name: "gitlab", connect: "secret", git: true }).git, true);
  assert.equal(Connector.parse({ name: "firecrawl", connect: "secret" }).git, false);
});

test("a machine must name a provider and a state the server reports", () => {
  const base = { name: "dev", provider: "e2b", state: "running", kind: "sandbox", paired_ades: [] };
  assert.equal(Machine.parse(base).name, "dev");
  assert.throws(() => Machine.parse({ ...base, provider: "" }));
  assert.throws(() => Machine.parse({ ...base, state: "ready" }));
  assert.equal(Machine.parse({ ...base, state: "paused" }).state, "paused");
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

test("a pairing link is a non-empty string the app shows once", () => {
  assert.equal(PairingLink.parse({ link: "t3code://pair?x=1" }).link, "t3code://pair?x=1");
  assert.throws(() => PairingLink.parse({ link: "" }));
  assert.throws(() => PairingLink.parse({}));
});

test("the service apps list names each app, its label, where it lists machines, and its desktop version or none", () => {
  const apps = ServiceAdes.parse([{ name: "t3", label: "T3 Code", removeFrom: "Settings → Environments", desktop: "0.1.12" }, { name: "t3", label: "T3 Code", removeFrom: "x", desktop: null }]);
  assert.equal(apps[1]!.desktop, null);
  assert.throws(() => ServiceAdes.parse([{ name: "t3", label: "T3 Code", removeFrom: "x" }]));
});
