// The core's boundary (design 3.1, 4.1, 7): it imports no profile, reads no client name, and never calls the client's fs or terminal methods.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const CORE = new URL("./", import.meta.url);
const coreSources = readdirSync(CORE, { withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts"))
  .map((e) => readFileSync(new URL(e.name, CORE), "utf8"))
  .join("\n");

test("the core imports no profile", () => {
  assert.doesNotMatch(coreSources, /from\s+["'][^"']*profiles\//);
});

test("the core reads no client name", () => {
  assert.doesNotMatch(coreSources, /clientInfo/);
});

test("the core never names the client's fs or terminal methods", () => {
  assert.doesNotMatch(coreSources, /["'`](fs|terminal)\//);
});
