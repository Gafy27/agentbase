import assert from "node:assert/strict";
import { test } from "node:test";
import { boat } from "./index.ts";
import { typeOf } from "./sizes.ts";

test("every size a boat record may name has its machine type, and no other size does", () => {
  assert.ok("pairs" in boat.limits.sizes);
  for (const [cpu, memory] of boat.limits.sizes.pairs) assert.ok(typeOf(cpu, memory));
  assert.equal(typeOf(4, 8), "default");
  assert.throws(() => typeOf(4, 4), /no machine type/);
});
