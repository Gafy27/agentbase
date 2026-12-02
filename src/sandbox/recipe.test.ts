import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// The recipe is the one artifact copied to every sandbox, so no build argument or environment line may carry a credential,
// and it sets no user (P6.1 D1, D2, L1).
test("the recipe names no credential in an ARG or ENV, and sets neither ENV nor USER", async () => {
  const text = await readFile(new URL("../../image/Dockerfile", import.meta.url), "utf8");
  assert.doesNotMatch(text, /^\s*(ARG|ENV)\s+\w*(TOKEN|SECRET|PASSWORD|CREDENTIAL|API_?KEY)/im);
  assert.doesNotMatch(text, /^\s*(ENV|USER)\s/im);
});
