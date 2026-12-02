import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { open, seal, VaultKey } from "./vault.ts";

test("a sealed token opens with the same key, and the stored bytes do not contain it", () => {
  const key = randomBytes(32);
  const sealed = seal(key, "sk-ant-oat01-abc");
  assert.equal(open(key, sealed), "sk-ant-oat01-abc");
  assert.equal(sealed.includes("sk-ant-oat01-abc"), false);
  assert.notDeepEqual(seal(key, "sk-ant-oat01-abc"), sealed, "each seal uses a fresh nonce");
});

test("a wrong key or a changed byte is refused, never opened to garbage", () => {
  const key = randomBytes(32);
  const sealed = seal(key, "sk-ant-oat01-abc");
  assert.throws(() => open(randomBytes(32), sealed));
  const changed = Buffer.from(sealed);
  changed[changed.length - 1] ^= 1;
  assert.throws(() => open(key, changed));
});

test("the key is 32 bytes of base64", () => {
  assert.equal(VaultKey.parse(randomBytes(32).toString("base64")).length, 32);
  assert.throws(() => VaultKey.parse(randomBytes(16).toString("base64")));
  assert.throws(() => VaultKey.parse("not base64!"));
});
