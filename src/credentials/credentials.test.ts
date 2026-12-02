import { test } from "node:test";
import assert from "node:assert/strict";
import { CredentialRef, NoCredentialError, loadCredential, payerFor, scrub, type SecretStore } from "./credentials.ts";

const api = (provider: "anthropic" | "openai") => CredentialRef.parse({ kind: "api_key", provider, path: `org/${provider}` });

test("the sender's subscription pays when it is live and the operator allows it, even when the org has a key (P9.1 D3)", () => {
  assert.equal(payerFor({ subscription: true, allowed: true, api_key: true }), "subscription");
});

test("without a usable subscription, the org's key pays (P9.1 D3)", () => {
  assert.equal(payerFor({ subscription: false, allowed: true, api_key: true }), "api_key");
  assert.equal(payerFor({ subscription: true, allowed: false, api_key: true }), "api_key", "a subscription the operator has not enabled is skipped");
  assert.equal(payerFor({ subscription: false, allowed: false, api_key: true }), "api_key", "a turn with no person still has the org's key");
});

test("with neither, nothing pays and the turn fails before a sandbox exists (P9.1 D3)", () => {
  assert.equal(payerFor({ subscription: false, allowed: true, api_key: false }), null);
  assert.equal(payerFor({ subscription: true, allowed: false, api_key: false }), null);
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
