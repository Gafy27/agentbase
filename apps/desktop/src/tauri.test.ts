import { test } from "node:test";
import assert from "node:assert/strict";
import { fromBase64 } from "./tauri.ts";

test("terminal output in base64 comes back as the same bytes, including ones that are not text", () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const text = Buffer.from(bytes).toString("base64");
  assert.deepEqual(fromBase64(text), bytes);
  assert.equal(fromBase64("").length, 0);
});
