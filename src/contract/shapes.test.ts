// The API's shapes as the desktop app and the CLI read them. These moved here from the desktop's schemas (apps/desktop/src/schemas.ts):
// the contract is the one place the API's shapes are kept, so each host's tests read the same rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ade, Ades } from "./ades.ts";
import { Subscriptions } from "./agents.ts";
import { Connection, Connector, SignInPoll, SignInStarted } from "./connections.ts";
import { Machine, PairingLink } from "./machines.ts";

const machine = { id: "m-1", name: "dev", provider: "e2b", cpu: null, memory_gib: null, timeout_minutes: 30, state: "running", kind: "sandbox", paired_ades: [] };

test("a connector is a git forge only when the server says so, and says so every time", () => {
  assert.equal(Connector.parse({ name: "gitlab", connect: "secret", git: true }).git, true);
  assert.equal(Connector.parse({ name: "firecrawl", connect: "secret", git: false }).git, false);
  assert.throws(() => Connector.parse({ name: "gitlab", connect: "secret" }), "git is required: a connector does not default to not a forge");
});

test("a machine names a provider, and a state the server reports", () => {
  assert.equal(Machine.parse(machine).name, "dev");
  assert.throws(() => Machine.parse({ ...machine, provider: "" }));
  assert.throws(() => Machine.parse({ ...machine, state: "ready" }));
  assert.equal(Machine.parse({ ...machine, state: "paused" }).state, "paused");
});

test("a connector without connect kind is refused", () => {
  assert.throws(() => Connector.parse({ name: "github", connect: "oauth", git: true }));
});

test("a sign-in's answers parse, and a page that is not https or a state that is unknown is refused", () => {
  assert.equal(Connector.parse({ name: "github", connect: "secret", git: true, sign_in: { kind: "github-app", app_client_id: null, install_url: null } }).sign_in?.kind, "github-app");
  assert.equal(Connector.parse({ name: "gitlab", connect: "secret", git: true }).sign_in, undefined);
  const started = { flow: "f", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 };
  assert.equal(SignInStarted.parse(started).user_code, "ABCD-1234");
  assert.throws(() => SignInStarted.parse({ ...started, verification_uri: "http://github.com/login/device" }));
  assert.deepEqual(SignInPoll.parse({ state: "pending", interval: 10 }), { state: "pending", interval: 10 });
  assert.equal(SignInPoll.parse({ state: "connected", id: "c", connector: "github", login: "octocat" }).state, "connected");
  assert.throws(() => SignInPoll.parse({ state: "maybe" }));
  assert.equal(Connection.parse({ id: "c", connector: "github", account: "", signed_in_as: "octocat", expires_at: "2026-12-18T20:00:00.000Z" }).signed_in_as, "octocat");
});

test("a login is listed by provider and expiry; a value in the reply is dropped, never kept", () => {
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
    { name: "t3", label: "T3 Code", kind: "pair", removeFrom: "Settings → Environments", scheme: "t3code", desktop: "0.1.12", pasteInto: null },
    { name: "t3", label: "T3 Code", kind: "pair", removeFrom: "x", scheme: "t3code", desktop: null, pasteInto: null },
    { name: "orca", label: "Orca", kind: "pair", removeFrom: "x", scheme: "orca", pasteInto: "Settings → Remote Orca Servers → Add Server", desktop: "1.4.313" },
    { name: "herdr", label: "Herdr", kind: "terminal" },
  ]);
  assert.equal(list[1]!.kind === "pair" && list[1]!.desktop, null);
  assert.equal(list[0]!.kind === "pair" && list[0]!.pasteInto, null, "a link that is opened has nowhere to paste");
  assert.equal(list[2]!.kind === "pair" && list[2]!.pasteInto, "Settings → Remote Orca Servers → Add Server");
  list.splice(2, 1);
  assert.equal(list[2]!.kind, "terminal");
  assert.throws(() => Ades.parse([{ name: "t3", label: "T3 Code", kind: "pair", removeFrom: "x", scheme: "t3code", pasteInto: null }]), "a paired app needs its desktop version or null");
  assert.throws(() => Ades.parse([{ name: "x", label: "X", kind: "host" }]), "an unknown kind is refused");
  assert.ok(Ade.safeParse({ name: "herdr", label: "Herdr", kind: "terminal" }).success);
});
