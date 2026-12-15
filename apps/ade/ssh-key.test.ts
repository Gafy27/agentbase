import assert from "node:assert/strict";
import { test } from "node:test";
import { ephemeralKey } from "./ssh-key.ts";

test("an ephemeral key is an OpenSSH ed25519 pair carrying its comment", () => {
  const key = ephemeralKey("agentbase-test");
  assert.match(key.publicKey, /^ssh-ed25519 [A-Za-z0-9+/=]+ agentbase-test$/);
  assert.match(key.privatePem, /^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
  assert.match(key.privatePem, /-----END OPENSSH PRIVATE KEY-----\n$/);
});

test("every call makes a new key", () => {
  assert.notEqual(ephemeralKey("a").publicKey, ephemeralKey("a").publicKey);
});
