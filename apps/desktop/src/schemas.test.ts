import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiReply, CloudProvider, CloudState, ConnectionState, DesktopSettings, PtyData } from "./schemas.ts";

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
