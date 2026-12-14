// P5.1 D1, D7, P8.1 D7, P16.1 D1: a sandbox record is checked by zod against its provider's sizes, and the defaults fill in.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PROVIDERS, ProviderName, SandboxRecordSchema } from "./record.ts";

const issues = (value: unknown) => {
  const r = SandboxRecordSchema.safeParse(value);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

test("a record with no size takes the provider's defaults: the base image's for E2B, one vCPU and GiB for Daytona (P5.1 D7)", () => {
  assert.deepEqual(SandboxRecordSchema.parse({ provider: "e2b" }), { provider: "e2b", cpu: null, memory_gib: null, timeout_minutes: 10, image: null, connection: null });
  assert.deepEqual(SandboxRecordSchema.parse({ provider: "daytona" }), { provider: "daytona", cpu: 1, memory_gib: 1, timeout_minutes: 10, image: null, connection: null });
});

test("E2B and InstaBox take only their allowed pairs, and cpu and memory are set together (Q4, P1.1 D7)", () => {
  assert.deepEqual(SandboxRecordSchema.parse({ provider: "e2b", cpu: 2, memory_gib: 4 }).cpu, 2);
  assert.match(issues({ provider: "e2b", cpu: 2 }).join(), /cpu and memory_gib must be set together/);
  assert.match(issues({ provider: "e2b", cpu: 3, memory_gib: 4 }).join(), /3 vCPU with 4 GiB is not an allowed size/);
  assert.deepEqual(issues({ provider: "instabox", cpu: 8, memory_gib: 16 }), []);
});

test("ranges and timeouts are checked per provider (P1.1 D7)", () => {
  assert.match(issues({ provider: "daytona", cpu: 9 }).join(), /Too big/);
  assert.match(issues({ provider: "instabox", timeout_minutes: 31 }).join(), /Too big/);
  assert.deepEqual(issues({ provider: "freestyle", cpu: 32, memory_gib: 64 }), []);
  assert.match(issues({ provider: "freestyle", cpu: 33, memory_gib: 64 }).join(), /Too big/);
});

test("names and images have their shapes, and an unknown provider is refused (P5.1 D1, P8.1 D7)", () => {
  assert.match(issues({ provider: "e2b", connection: "Bad Name" }).join(), /lowercase letters/);
  assert.match(issues({ provider: "e2b", image: "bad image!" }).join(), /provider snapshot/);
  assert.match(issues({ provider: "nope" }).join(), /Invalid discriminator/);
  assert.match(issues({ provider: "e2b", unknown: 1 }).join(), /Unrecognized key/);
});

test("device is a machine provider, not a sandbox provider: it has no sizes, driver or key (docs/device-sandboxes.md)", () => {
  assert.ok(PROVIDERS.includes("device"));
  assert.equal(ProviderName.safeParse("device").success, true);
  assert.equal(SandboxRecordSchema.safeParse({ provider: "device" }).success, false);
});
