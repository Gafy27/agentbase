// P12.1 D13: the agent file's optional connectors field.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonicalSpec, parseAgentSpec } from "./index.ts";

const BASE = readFileSync(new URL("./examples/support-triage.agent.yaml", import.meta.url), "utf8");

test("an agent file lists its connectors, with access defaulting to read (P12.1 D13)", () => {
  const parsed = parseAgentSpec(`${BASE}\nconnectors:\n  github:\n    repositories: [acme/web, acme/api]\n  firecrawl: {}\n`);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.spec.connectors, { github: { repositories: ["acme/web", "acme/api"], access: "read" }, firecrawl: {} });
  const wildcard = parseAgentSpec(`${BASE}\nconnectors:\n  github:\n    repositories: "*"\n`);
  assert.ok(wildcard.ok);
  assert.deepEqual(wildcard.spec.connectors, { github: { repositories: "*", access: "read" } });
});

test("GitHub access is read or write, and any other value is refused (user rules)", () => {
  const write = parseAgentSpec(`${BASE}\nconnectors:\n  github:\n    repositories: "*"\n    access: write\n`);
  assert.ok(write.ok, "an agent may ask for write; the connection decides whether it gets it");
  const admin = parseAgentSpec(`${BASE}\nconnectors:\n  github:\n    repositories: "*"\n    access: admin\n`);
  assert.ok(!admin.ok && admin.issues.some((i) => i.path === "connectors.github.access"));
});

test("a malformed connector entry is refused with the path that is wrong (P12.1 D13)", () => {
  const bad = parseAgentSpec(`${BASE}\nconnectors:\n  github:\n    repositories: [acme]\n`);
  assert.ok(!bad.ok);
  assert.ok(bad.issues.some((i) => i.path === "connectors.github.repositories.0" && i.message === "must be owner/name"));
  const unknown = parseAgentSpec(`${BASE}\nconnectors:\n  slack: {}\n`);
  assert.ok(!unknown.ok);
});

test("an agent without connectors keeps its canonical form, and the list is sorted in the canonical form (P1.1 D4, P12.1 D13)", () => {
  const plain = parseAgentSpec(BASE);
  assert.ok(plain.ok);
  assert.ok(!canonicalSpec(plain.spec).text.includes('"connectors"'));
  const listed = parseAgentSpec(`${BASE}\nconnectors:\n  github:\n    repositories: [acme/web, acme/api]\n`);
  assert.ok(listed.ok);
  assert.ok(canonicalSpec(listed.spec).text.includes('"repositories":["acme/api","acme/web"]'));
});
