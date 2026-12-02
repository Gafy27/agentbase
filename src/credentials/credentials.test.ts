import { test } from "node:test";
import assert from "node:assert/strict";
import { CredentialRef, NoCredentialError, loadCredential, pickCredential, scrub, type SecretStore } from "./credentials.ts";

const api = (provider: "anthropic" | "openai") => CredentialRef.parse({ kind: "api_key", provider, path: `org/${provider}` });
const sub = (provider: "anthropic" | "openai") => CredentialRef.parse({ kind: "subscription", provider, path: `key/${provider}` });

test("a run uses the subscription for its provider over the org API key (D4, Q15 A)", () => {
  assert.equal(pickCredential("claude-code", [api("anthropic"), sub("anthropic")]).path, "key/anthropic");
});

test("without a subscription, the run uses the org API key for its provider (D4)", () => {
  assert.equal(pickCredential("codex", [api("anthropic"), api("openai")]).path, "org/openai");
});

test("a credential for another provider never serves a run (D4)", () => {
  assert.throws(() => pickCredential("codex", [sub("anthropic"), api("anthropic")]), NoCredentialError);
});

test("a run with no credential fails and names what to connect (D4)", () => {
  assert.throws(() => pickCredential("claude-code", []), /no anthropic credential: add a anthropic API key or connect a anthropic subscription/);
});

test("a credential reference must name a kind, a provider and a path (D1, D2)", () => {
  assert.equal(CredentialRef.safeParse({ kind: "password", provider: "openai", path: "x" }).success, false);
  assert.equal(CredentialRef.safeParse({ kind: "api_key", provider: "openai", path: "" }).success, false);
});

test("the value is read from the secret store for the run (D1)", async () => {
  const store: SecretStore = { get: async (path) => (path === "org/openai" ? "sk-test" : null) };
  assert.equal(await loadCredential(store, api("openai")), "sk-test");
});

test("a reference with no stored value fails instead of running without a credential (D1)", async () => {
  const store: SecretStore = { get: async () => null };
  await assert.rejects(loadCredential(store, api("openai")), NoCredentialError);
});

test("scrub replaces a value wherever it appears in a payload, keeping keys and non-strings (D6)", () => {
  const payload = { text: "key is sk-1", nested: { list: ["sk-1 and more", 7, null] }, "sk-1": true };
  assert.deepEqual(scrub(payload, ["sk-1"]), {
    text: "key is [redacted]",
    nested: { list: ["[redacted] and more", 7, null] },
    "sk-1": true,
  });
});

test("scrub leaves text alone when no value matches, and ignores an empty value (D6)", () => {
  assert.equal(scrub("nothing here", ["sk-1", ""]), "nothing here");
});
