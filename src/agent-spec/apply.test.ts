import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyAgentSpec, DuplicateVersionError, type AgentStore, type VersionRecord } from "./apply.ts";
import { MemoryAgentStore } from "./memory-store.ts";

const EXAMPLE = readFileSync(new URL("./examples/support-triage.agent.yaml", import.meta.url), "utf8");
const CHANGED = EXAMPLE.replace("Never close a ticket.", "Never close or reopen a ticket.");

function fixedClock(): () => Date {
  const at = new Date("2026-12-02T09:00:00Z");
  return () => at;
}

test("the first apply creates version 1 and stores both forms", async () => {
  const store = new MemoryAgentStore();
  const result = await applyAgentSpec(store, "org-a", EXAMPLE, fixedClock());
  assert.ok(result.ok);
  assert.equal(result.ok && result.created, true);
  assert.equal(result.ok && result.version, 1);
  assert.equal(store.rows.length, 1);
  assert.equal(store.rows[0]!.yaml, EXAMPLE);
  assert.match(store.rows[0]!.canonical, /^\{"agent"/);
  assert.equal(store.rows[0]!.createdAt, "2026-12-02T09:00:00.000Z");
});

test("applying the same file twice returns the same version and creates nothing (G2)", async () => {
  const store = new MemoryAgentStore();
  const first = await applyAgentSpec(store, "org-a", EXAMPLE);
  const second = await applyAgentSpec(store, "org-a", EXAMPLE);
  assert.ok(first.ok && second.ok);
  assert.equal(second.ok && second.created, false);
  assert.equal(second.ok && second.versionId, first.ok && first.versionId);
  assert.equal(second.ok && second.version, 1);
  assert.equal(store.rows.length, 1);
});

test("the same content with different formatting resolves to the same version", async () => {
  const store = new MemoryAgentStore();
  const first = await applyAgentSpec(store, "org-a", EXAMPLE);
  const reformatted = `# retyped by hand\n${EXAMPLE.replace("sandbox:\n  provider: e2b\n  cpu: 2\n  memory_gib: 4", "sandbox:\n  memory_gib: 4\n  cpu: 2\n  provider: e2b\n  timeout_minutes: 10")}`;
  const second = await applyAgentSpec(store, "org-a", reformatted);
  assert.ok(first.ok && second.ok);
  assert.equal(second.ok && second.created, false);
  assert.equal(store.rows.length, 1);
});

test("a changed file under the same name creates the next version (D5)", async () => {
  const store = new MemoryAgentStore();
  const v1 = await applyAgentSpec(store, "org-a", EXAMPLE);
  const v2 = await applyAgentSpec(store, "org-a", CHANGED);
  assert.ok(v1.ok && v2.ok);
  assert.equal(v2.ok && v2.created, true);
  assert.equal(v2.ok && v2.version, 2);
  assert.notEqual(v2.ok && v2.versionId, v1.ok && v1.versionId);
  assert.equal(store.rows.length, 2);
});

test("re-applying an older content returns that older version, not a new one", async () => {
  const store = new MemoryAgentStore();
  const v1 = await applyAgentSpec(store, "org-a", EXAMPLE);
  await applyAgentSpec(store, "org-a", CHANGED);
  const back = await applyAgentSpec(store, "org-a", EXAMPLE);
  assert.ok(v1.ok && back.ok);
  assert.equal(back.ok && back.created, false);
  assert.equal(back.ok && back.version, 1);
  assert.equal(back.ok && back.versionId, v1.ok && v1.versionId);
  assert.equal(store.rows.length, 2);
});

test("an invalid file is rejected with every issue and stores nothing", async () => {
  const store = new MemoryAgentStore();
  const result = await applyAgentSpec(store, "org-a", `${EXAMPLE.replace("harness: claude-code", "harness: cursor")}\nextra: 1\n`);
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.errors.length >= 2, JSON.stringify(result));
  assert.equal(store.rows.length, 0);
});

test("the next version number follows the highest existing one", async () => {
  const store = new MemoryAgentStore();
  await applyAgentSpec(store, "org-a", EXAMPLE);
  await applyAgentSpec(store, "org-a", CHANGED);
  const third = await applyAgentSpec(store, "org-a", EXAMPLE.replace("Never close a ticket.", "Escalate doubtful tickets."));
  assert.ok(third.ok);
  assert.equal(third.ok && third.version, 3);
});

test("orgs are isolated: the same spec gets version 1 in each", async () => {
  const store = new MemoryAgentStore();
  const a = await applyAgentSpec(store, "org-a", EXAMPLE);
  const b = await applyAgentSpec(store, "org-b", EXAMPLE);
  assert.ok(a.ok && b.ok);
  assert.equal(a.ok && a.version, 1);
  assert.equal(b.ok && b.version, 1);
  assert.equal(a.ok && a.versionId, b.ok && b.versionId);
  assert.equal(store.rows.length, 2);
});

test("a concurrent apply of the same content returns the existing version", async () => {
  // Another request inserts the same version between our lookup and our insert.
  const inner = new MemoryAgentStore();
  const racing: AgentStore = {
    findVersion: (org, agent, id) => inner.findVersion(org, agent, id),
    latestNumber: (org, agent) => inner.latestNumber(org, agent),
    async insertVersion(record: VersionRecord) {
      await inner.insertVersion(record);
      throw new DuplicateVersionError("lost the race");
    },
  };
  let lookups = 0;
  const racingLookup: AgentStore = {
    ...racing,
    async findVersion(org, agent, id) {
      lookups += 1;
      return lookups === 1 ? null : inner.findVersion(org, agent, id);
    },
  };
  const result = await applyAgentSpec(racingLookup, "org-a", EXAMPLE);
  assert.ok(result.ok);
  assert.equal(result.ok && result.created, false);
  assert.equal(inner.rows.length, 1);
});

test("a concurrent apply of other content takes the next free number", async () => {
  const inner = new MemoryAgentStore();
  await applyAgentSpec(inner, "org-a", CHANGED); // version 1 is someone else's content
  let numberCalls = 0;
  const racing: AgentStore = {
    findVersion: (org, agent, id) => inner.findVersion(org, agent, id),
    async latestNumber(org, agent) {
      numberCalls += 1;
      return numberCalls === 1 ? 0 : inner.latestNumber(org, agent); // stale on the first read
    },
    insertVersion: (record) => inner.insertVersion(record),
  };
  const result = await applyAgentSpec(racing, "org-a", EXAMPLE);
  assert.ok(result.ok);
  assert.equal(result.ok && result.version, 2);
  assert.equal(inner.rows.length, 2);
});

test("apply gives up after repeated conflicts instead of looping forever", async () => {
  const always: AgentStore = {
    findVersion: async () => null,
    latestNumber: async () => 0,
    insertVersion: async () => {
      throw new DuplicateVersionError("always");
    },
  };
  await assert.rejects(applyAgentSpec(always, "org-a", EXAMPLE), DuplicateVersionError);
});
