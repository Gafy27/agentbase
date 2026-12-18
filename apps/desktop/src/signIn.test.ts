import { test } from "node:test";
import assert from "node:assert/strict";
import { signInPageOk } from "./signIn.ts";
import { Connection, Connector, SignInPoll, SignInStarted } from "./schemas.ts";

test("the code is typed only on the GitHub the sign-in is for", () => {
  assert.equal(signInPageOk("https://github.com/login/device", undefined), true);
  assert.equal(signInPageOk("https://ghe.example.com/login/device", "https://ghe.example.com"), true);
  assert.equal(signInPageOk("https://github.com/login/device", "https://ghe.example.com"), false);
  assert.equal(signInPageOk("http://github.com/login/device", undefined), false);
  assert.equal(signInPageOk("https://github.com.evil.example/login/device", undefined), false);
  assert.equal(signInPageOk("not a url", undefined), false);
});

test("the sign-in's answers parse, and an unknown state or a page that is not https is refused", () => {
  assert.equal(Connector.parse({ name: "github", connect: "secret", git: true, sign_in: { kind: "github-app", app_client_id: null } }).sign_in?.kind, "github-app");
  assert.equal(Connector.parse({ name: "gitlab", connect: "secret", git: true }).sign_in, undefined);
  const started = { flow: "f", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 };
  assert.equal(SignInStarted.parse(started).user_code, "ABCD-1234");
  assert.throws(() => SignInStarted.parse({ ...started, verification_uri: "http://github.com/login/device" }));
  assert.deepEqual(SignInPoll.parse({ state: "pending", interval: 10 }), { state: "pending", interval: 10 });
  assert.equal(SignInPoll.parse({ state: "connected", id: "c", connector: "github", login: "octocat" }).state, "connected");
  assert.throws(() => SignInPoll.parse({ state: "maybe" }));
  assert.equal(Connection.parse({ id: "c", connector: "github", account: "", signed_in_as: "octocat", expires_at: "2026-12-18T20:00:00.000Z" }).signed_in_as, "octocat");
});
