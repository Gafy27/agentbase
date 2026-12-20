import { test } from "node:test";
import assert from "node:assert/strict";
import { Ades, ApiReply, CloudProvider, CloudState, Connector, ConnectionState, DesktopSettings, Machine, PairingLink, PtyData, Subscriptions } from "./schemas.ts";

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
  assert.throws(() => PtyData.parse({ id: 1, data: [0, 255] }));
  assert.throws(() => PtyData.parse({ id: 1, data: "not base64!" }));
  assert.equal(PtyData.parse({ id: 1, data: "AP8=" }).data, "AP8=");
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

test("the ADE list: a paired app names its label, where it lists machines, its link scheme and its desktop version or none; a terminal ADE is just a name and label", () => {
  const list = Ades.parse([
    { name: "t3", label: "T3 Code", kind: "pair", removeFrom: "Settings → Environments", scheme: "t3code", desktop: "0.1.12" },
    { name: "t3", label: "T3 Code", kind: "pair", removeFrom: "x", scheme: "t3code", desktop: null },
    { name: "orca", label: "Orca", kind: "pair", removeFrom: "x", scheme: "orca", pasteInto: "Settings → Remote Orca Servers → Add Server", desktop: "1.4.313" },
    { name: "herdr", label: "Herdr", kind: "terminal" },
  ]);
  assert.equal(list[1]!.kind === "pair" && list[1]!.desktop, null);
  assert.equal(list[0]!.kind === "pair" && list[0]!.pasteInto, null, "a link that is opened has nowhere to paste");
  assert.equal(list[2]!.kind === "pair" && list[2]!.pasteInto, "Settings → Remote Orca Servers → Add Server");
  list.splice(2, 1);
  assert.equal(list[2]!.kind, "terminal");
  assert.throws(() => Ades.parse([{ name: "t3", label: "T3 Code", kind: "pair", removeFrom: "x", scheme: "t3code" }]), "a paired app needs its desktop version or null");
  assert.throws(() => Ades.parse([{ name: "x", label: "X", kind: "host" }]), "an unknown kind is refused");
});

test("the cloud state the shell sends names the mode and the account, and no token", () => {
  const state = { mode: "cloud", configured: true, pending: false, email: "a@example.com", error: null };
  assert.deepEqual(CloudState.parse(state), state);
  assert.throws(() => CloudState.parse({ ...state, mode: "remote" }));
  assert.throws(() => CloudState.parse({ mode: "local", configured: true, pending: false, email: null }));
});

test("only the two sign-in providers the project has are offered", () => {
  assert.equal(CloudProvider.parse("github"), "github");
  assert.throws(() => CloudProvider.parse("gitlab"));
});

test("the server list names a server, an https address and whether it is signed in, and holds no token", () => {
  const state = ConnectionState.parse({
    current: "staging",
    servers: [
      { name: "local", url: "http://127.0.0.1:3000", local: true, signedIn: true },
      { name: "staging", url: "https://staging.example.com", local: false, signedIn: false },
    ],
    pending: false,
    error: null,
  });
  assert.equal(state.current, "staging");
  assert.equal(JSON.stringify(state).includes("token"), false);
});

test("a server name is lowercase letters, digits and dashes, and the list is never empty", () => {
  const server = { url: "https://staging.example.com", local: false, signedIn: true };
  assert.throws(() => ConnectionState.parse({ current: "Staging", servers: [{ name: "Staging", ...server }], pending: false, error: null }));
  assert.throws(() => ConnectionState.parse({ current: "local", servers: [], pending: false, error: null }));
  assert.throws(() => ConnectionState.parse({ current: "x", servers: [{ name: "x", url: "not a url", local: false, signedIn: true }], pending: false, error: null }));
});
