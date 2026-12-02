import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseAgentSpec, type SpecIssue } from "./schema.ts";

const EXAMPLE = readFileSync(new URL("./examples/support-triage.agent.yaml", import.meta.url), "utf8");

function withEdit(from: string, to: string): string {
  assert.ok(EXAMPLE.includes(from), `fixture does not contain: ${from}`);
  return EXAMPLE.replace(from, to);
}

function issuesOf(text: string): SpecIssue[] {
  const result = parseAgentSpec(text);
  assert.equal(result.ok, false, "expected the spec to be rejected");
  return result.ok ? [] : result.issues;
}

function expectIssue(issues: SpecIssue[], path: string, pattern: RegExp): void {
  assert.ok(
    issues.some((i) => i.path === path && pattern.test(i.message)),
    `no issue at "${path}" matching ${pattern}; got ${JSON.stringify(issues)}`,
  );
}

function sandboxBlock(lines: string): string {
  return withEdit("sandbox:\n  provider: e2b\n  cpu: 2\n  memory_gib: 4\n", `sandbox:\n${lines}\n`);
}

test("the example spec parses and gets its defaults filled in", () => {
  const result = parseAgentSpec(EXAMPLE);
  assert.equal(result.ok, true, JSON.stringify(result.ok ? null : result.issues));
  if (!result.ok) return;
  const spec = result.spec;
  assert.equal(spec.agent.name, "support-triage");
  assert.deepEqual(spec.run, { harness: "claude-code", model: { id: "claude-sonnet-5-5" } });
  assert.deepEqual(spec.sandbox, { provider: "e2b", cpu: 2, memory_gib: 4, timeout_minutes: 10, image: null, connection: null, id: null });
  assert.equal(spec.mcp_servers[0]!.url, "https://mcp.linear.app/mcp");
  assert.deepEqual(spec.mcp_servers[0]!.headers, { Authorization: "Bearer ${LINEAR_TOKEN}" });
  assert.deepEqual(spec.secrets, [
    { name: "LINEAR_TOKEN", description: "Linear API key for the triage bot", used_by: ["mcp_servers/linear"] },
  ]);
  assert.deepEqual(spec.permissions.allow, [
    { tool: "read", match: null },
    { tool: "grep", match: null },
  ]);
  assert.equal(spec.permissions.deny.length, 2);
  assert.deepEqual(spec.env, { TRIAGE_QUEUE: "support" });
});

test("an unknown top-level field is rejected by name", () => {
  expectIssue(issuesOf(`uap: 1\n${EXAMPLE}`), "uap", /unknown field/);
});

test("every error is reported in one pass", () => {
  const text = `uap: 1\n${withEdit("harness: claude-code", "harness: cursor").replace("provider: e2b", "provider: modal")}`;
  const issues = issuesOf(text);
  expectIssue(issues, "uap", /unknown field/);
  expectIssue(issues, "run.harness", /must be one of claude-code, codex/);
  expectIssue(issues, "sandbox.provider", /must be one of e2b, daytona, instabox, freestyle/);
  assert.ok(issues.length >= 3, JSON.stringify(issues));
});

test("codex is accepted as a harness", () => {
  assert.equal(parseAgentSpec(withEdit("harness: claude-code", "harness: codex")).ok, true);
});

test("E2B sizes must be one of the prebuilt pairs, set together", () => {
  expectIssue(issuesOf(sandboxBlock("    provider: e2b\n    cpu: 3\n    memory_gib: 4")), "sandbox", /3 vCPU with 4 GiB is not an allowed size/);
  expectIssue(issuesOf(sandboxBlock("    provider: e2b\n    cpu: 2")), "sandbox", /must be set together/);
  assert.equal(parseAgentSpec(sandboxBlock("    provider: e2b\n    cpu: 4\n    memory_gib: 8")).ok, true);
});

test("E2B without a size uses the base image size (null in the spec)", () => {
  const result = parseAgentSpec(sandboxBlock("    provider: e2b"));
  assert.equal(result.ok && result.spec.sandbox.cpu, null);
  assert.equal(result.ok && result.spec.sandbox.memory_gib, null);
});

test("Daytona ranges are enforced and default to 1 vCPU and 1 GiB", () => {
  expectIssue(issuesOf(sandboxBlock("    provider: daytona\n    cpu: 5\n    memory_gib: 2")), "sandbox.cpu", /between 1 and 4/);
  expectIssue(issuesOf(sandboxBlock("    provider: daytona\n    cpu: 2\n    memory_gib: 9")), "sandbox.memory_gib", /between 1 and 8/);
  const result = parseAgentSpec(sandboxBlock("    provider: daytona"));
  assert.ok(result.ok);
  assert.deepEqual([result.ok && result.spec.sandbox.cpu, result.ok && result.spec.sandbox.memory_gib], [1, 1]);
});

test("Freestyle ranges are enforced; unset means the snapshot's size", () => {
  expectIssue(issuesOf(sandboxBlock("    provider: freestyle\n    cpu: 33\n    memory_gib: 2")), "sandbox.cpu", /between 1 and 32/);
  expectIssue(issuesOf(sandboxBlock("    provider: freestyle\n    cpu: 2\n    memory_gib: 65")), "sandbox.memory_gib", /between 1 and 64/);
  const result = parseAgentSpec(sandboxBlock("    provider: freestyle\n    cpu: 3\n    memory_gib: 6"));
  assert.deepEqual(result.ok && [result.spec.sandbox.cpu, result.spec.sandbox.memory_gib], [3, 6]);
  const unset = parseAgentSpec(sandboxBlock("    provider: freestyle"));
  assert.deepEqual(unset.ok && [unset.spec.sandbox.cpu, unset.spec.sandbox.memory_gib], [null, null]);
});

test("InstaBox defaults to 4 vCPU and 8 GiB, and its timeout must be 5 to 30 minutes", () => {
  const result = parseAgentSpec(sandboxBlock("    provider: instabox"));
  assert.ok(result.ok);
  assert.deepEqual(result.ok && [result.spec.sandbox.cpu, result.spec.sandbox.memory_gib], [4, 8]);
  expectIssue(issuesOf(sandboxBlock("    provider: instabox\n    timeout_minutes: 4")), "sandbox.timeout_minutes", /between 5 and 30/);
  assert.equal(parseAgentSpec(sandboxBlock("    provider: instabox\n    timeout_minutes: 30")).ok, true);
});

test("the idle timeout defaults to 10 minutes and must be a whole number", () => {
  const defaulted = parseAgentSpec(sandboxBlock("    provider: daytona"));
  assert.ok(defaulted.ok && defaulted.spec.sandbox.timeout_minutes === 10);
  expectIssue(issuesOf(sandboxBlock("    provider: daytona\n    timeout_minutes: 2.5")), "sandbox.timeout_minutes", /whole number/);
});

test("provider is required, and an image is accepted with one", () => {
  expectIssue(issuesOf(sandboxBlock("    cpu: 2\n    memory_gib: 4")), "sandbox.provider", /is required/);
  const withImage = parseAgentSpec(sandboxBlock("    provider: e2b\n    image: agentbase-base:v3"));
  assert.ok(withImage.ok && withImage.spec.sandbox.image === "agentbase-base:v3");
});

test("a real-looking credential is rejected, and the value is not echoed", () => {
  const token = `ghp_${"a".repeat(36)}`;
  const issues = issuesOf(withEdit('Authorization: "Bearer ${LINEAR_TOKEN}"', `Authorization: "Bearer ${token}"`));
  expectIssue(issues, "mcp_servers[0].headers.Authorization", /looks like a real credential \(GitHub token\)/);
  assert.ok(issues.every((i) => !i.message.includes(token)), "the credential value leaked into an error");
});

test("a placeholder with no declared secret is rejected", () => {
  const withoutSecrets = withEdit("secrets:\n  - name: LINEAR_TOKEN\n    description: Linear API key for the triage bot\n    used_by: [mcp_servers/linear]\n", "");
  expectIssue(issuesOf(withoutSecrets), "mcp_servers[0].headers.Authorization", /references \$\{LINEAR_TOKEN\}, which secrets does not declare/);
});

test("a declared secret must be used by a server whose header references it", () => {
  const wrongTarget = withEdit("used_by: [mcp_servers/linear]", "used_by: [mcp_servers/other]");
  expectIssue(issuesOf(wrongTarget), "secrets.LINEAR_TOKEN", /names no server in mcp_servers/);
  const noHeader = withEdit('      Authorization: "Bearer ${LINEAR_TOKEN}"', '      Authorization: "Bearer static"');
  expectIssue(issuesOf(noHeader), "secrets.LINEAR_TOKEN", /do not reference \$\{LINEAR_TOKEN\}/);
});

test("placeholders outside mcp_servers headers are rejected", () => {
  const issues = issuesOf(withEdit("You triage support tickets.", "You triage support tickets with ${LINEAR_TOKEN}."));
  expectIssue(issues, "instructions[0].content.text", /allowed only in mcp_servers headers/);
});

test("MCP servers must be HTTP over https", () => {
  expectIssue(issuesOf(withEdit("url: https://mcp.linear.app/mcp", "url: http://mcp.linear.app/mcp")), "mcp_servers[0].url", /must use https/);
  expectIssue(issuesOf(withEdit("transport: http", "transport: stdio")), "mcp_servers[0].transport", /must be "http"/);
});

test("duplicate YAML keys are rejected", () => {
  const issues = issuesOf(`${EXAMPLE}\nenv:\n  TRIAGE_QUEUE: other\n`);
  assert.ok(issues.some((i) => i.path === "(root)" && /YAML/.test(i.message)), JSON.stringify(issues));
});

test("YAML aliases are rejected", () => {
  const text = withEdit("description: Triages inbound support tickets in Linear.", "description: &d Triages inbound support tickets in Linear.").replace(
    "TRIAGE_QUEUE: support",
    "TRIAGE_QUEUE: *d",
  );
  expectIssue(issuesOf(text), "(root)", /alias/i);
});

test("env keys must be upper-case names and cannot shadow a secret", () => {
  expectIssue(issuesOf(withEdit("TRIAGE_QUEUE: support", "triage_queue: support")), "env.triage_queue", /upper-case/);
  expectIssue(issuesOf(withEdit("TRIAGE_QUEUE: support", "LINEAR_TOKEN: support")), "env.LINEAR_TOKEN", /declared as a secret/);
});

test("a duplicate permission rule is rejected", () => {
  expectIssue(issuesOf(withEdit("    - tool: grep", "    - tool: read")), "permissions.allow[1]", /duplicate rule/);
});

test("instructions need at least one block with text", () => {
  const blankText = EXAMPLE.replace(/text: \|\n[\s\S]*?\n\nmcp_servers:/, 'text: "   "\n\nmcp_servers:');
  expectIssue(issuesOf(blankText), "instructions[0].content.text", /must not be blank|must not be empty/);
  const noBlocks = EXAMPLE.replace(/instructions:\n[\s\S]*?\n\nmcp_servers:/, "instructions: []\n\nmcp_servers:");
  expectIssue(issuesOf(noBlocks), "instructions", /at least one block/);
});

test("an empty file and a non-mapping file are rejected", () => {
  expectIssue(issuesOf(""), "(root)", /must be a mapping/);
  expectIssue(issuesOf("- just\n- a list\n"), "(root)", /must be a mapping/);
});

test("required sections are reported when missing", () => {
  const withoutRun = withEdit("run:\n  harness: claude-code\n  model:\n    id: claude-sonnet-5-5\n\n", "");
  expectIssue(issuesOf(withoutRun), "run", /is required/);
});

test("a non-string value where text is expected is rejected", () => {
  expectIssue(issuesOf(withEdit("description: Triages inbound support tickets in Linear.", "description: 42")), "agent.description", /must be a string/);
});

test("agent names must be slugs", () => {
  expectIssue(issuesOf(withEdit("name: support-triage", "name: Support Triage")), "agent.name", /lowercase letters/);
});
