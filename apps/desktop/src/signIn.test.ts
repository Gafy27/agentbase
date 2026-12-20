import { test } from "node:test";
import assert from "node:assert/strict";
import { signInPageOk } from "./signIn.ts";

test("the code is typed only on the GitHub the sign-in is for", () => {
  assert.equal(signInPageOk("https://github.com/login/device", undefined), true);
  assert.equal(signInPageOk("https://ghe.example.com/login/device", "https://ghe.example.com"), true);
  assert.equal(signInPageOk("https://github.com/login/device", "https://ghe.example.com"), false);
  assert.equal(signInPageOk("http://github.com/login/device", undefined), false);
  assert.equal(signInPageOk("https://github.com.evil.example/login/device", undefined), false);
  assert.equal(signInPageOk("not a url", undefined), false);
});

