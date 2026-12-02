import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalSpec, canonicalJson } from "./canonical.ts";
import { parseAgentSpec, type AgentSpec } from "./schema.ts";

const EXAMPLE = readFileSync(new URL("./examples/support-triage.agent.yaml", import.meta.url), "utf8");

function specOf(text: string): AgentSpec {
  const result = parseAgentSpec(text);
  assert.equal(result.ok, true, JSON.stringify(result.ok ? null : result.issues));
  if (!result.ok) throw new Error("unreachable");
  return result.spec;
}

function idOf(text: string): string {
  return canonicalSpec(specOf(text)).versionId;
}

/** A small valid spec whose only variable part is the instructions block list. */
function withInstructions(blocks: string): string {
  return `agent:\n  name: order-check\nrun:\n  harness: codex\n  model:\n    id: gpt-5-codex\nsandbox:\n  provider: daytona\ninstructions:\n${blocks}`;
}

test("the version id is the lower-case SHA-256 hex of the canonical text", () => {
  const { text, versionId } = canonicalSpec(specOf(EXAMPLE));
  assert.match(versionId, /^[0-9a-f]{64}$/);
  assert.equal(versionId, createHash("sha256").update(text, "utf8").digest("hex"));
});

test("canonical JSON sorts keys at every depth and has no whitespace", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [true, null], c: "x" } }), '{"a":{"c":"x","d":[true,null]},"b":1}');
});

test("canonical JSON rejects non-integers, so one number has one spelling", () => {
  assert.throws(() => canonicalJson({ cpu: 2.5 }), /whole numbers/);
});

test("the canonical text begins with sorted top-level keys and filled defaults", () => {
  const { text } = canonicalSpec(specOf(EXAMPLE));
  assert.ok(
    text.startsWith('{"agent":{"description":"Triages inbound support tickets in Linear.","name":"support-triage"},"env":{"TRIAGE_QUEUE":"support"},"instructions":'),
    text,
  );
  assert.ok(text.includes('"timeout_minutes":10'), "the default timeout is written into the canonical form");
});

test("key order, comments and indentation do not change the id", () => {
  const reordered = `# a comment\n${EXAMPLE.replace(
    "agent:\n  name: support-triage\n  description: Triages inbound support tickets in Linear.\n",
    "agent:\n  description: Triages inbound support tickets in Linear.\n  name: support-triage\n",
  )}`;
  assert.equal(idOf(reordered), idOf(EXAMPLE));
});

test("the order of permission rules does not change the id", () => {
  const swapped = EXAMPLE.replace("    - tool: read\n    - tool: grep\n", "    - tool: grep\n    - tool: read\n");
  assert.notEqual(swapped, EXAMPLE, "fixture must change");
  assert.equal(idOf(swapped), idOf(EXAMPLE));
});

test("the order of MCP servers and secrets does not change the id", () => {
  const alpha = "  - name: alpha\n    transport: http\n    url: https://alpha.example.com/mcp\n";
  const linear = '  - name: linear\n    transport: http\n    url: https://mcp.linear.app/mcp\n    headers:\n      Authorization: "Bearer ${LINEAR_TOKEN}"\n';
  assert.ok(EXAMPLE.includes(linear), "fixture must contain the linear server block");
  const alphaFirst = EXAMPLE.replace(linear, alpha + linear);
  const alphaLast = EXAMPLE.replace(linear, linear + alpha);
  assert.equal(idOf(alphaFirst), idOf(alphaLast));
});

test("the order of instruction blocks changes the id, because it changes behaviour", () => {
  const ab = withInstructions("  - name: a-core\n    content:\n      text: First.\n  - name: b-extra\n    content:\n      text: Second.\n");
  const ba = withInstructions("  - name: b-extra\n    content:\n      text: Second.\n  - name: a-core\n    content:\n      text: First.\n");
  assert.notEqual(idOf(ab), idOf(ba));
});

test("a changed instruction changes the id", () => {
  assert.notEqual(idOf(EXAMPLE), idOf(EXAMPLE.replace("Never close a ticket.", "Never close or reopen a ticket.")));
});

test("line endings and surrounding whitespace in instruction text do not change the id", () => {
  const lf = withInstructions('  - name: core\n    content:\n      text: "Line one.\\nLine two."\n');
  const crlfPadded = withInstructions('  - name: core\n    content:\n      text: "  Line one.\\r\\nLine two.\\r\\n  "\n');
  assert.equal(idOf(crlfPadded), idOf(lf));
});

test("the example's version id is pinned", () => {
  // Pinned on purpose: a change to the canonical form or to a default changes every stored id,
  // which would break L2. Update this only with a new pass of P1.1.
  assert.equal(idOf(EXAMPLE), "55ab38813866a895c9f537b19d03024431a0c725841a9697a8a47b9e1ecf6638");
});
