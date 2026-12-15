import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelProvider, scrub } from "./credentials.ts";

test("a model provider name is lowercase letters, digits and dashes", () => {
  assert.equal(ModelProvider.safeParse("anthropic").success, true);
  assert.equal(ModelProvider.safeParse("x-ai2").success, true);
  assert.equal(ModelProvider.safeParse("OpenAI").success, false);
  assert.equal(ModelProvider.safeParse("").success, false);
});

test("scrub replaces a value wherever it appears in a payload, keeping keys and non-strings", () => {
  const payload = { text: "key is sk-1", nested: { list: ["sk-1 and more", 7, null] }, "sk-1": true };
  assert.deepEqual(scrub(payload, ["sk-1"]), {
    text: "key is [redacted]",
    nested: { list: ["[redacted] and more", 7, null] },
    "sk-1": true,
  });
});

test("scrub leaves text alone when no value matches, and ignores an empty value", () => {
  assert.equal(scrub("nothing here", ["sk-1", ""]), "nothing here");
});
