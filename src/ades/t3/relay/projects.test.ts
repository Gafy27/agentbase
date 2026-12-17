import assert from "node:assert/strict";
import { test } from "node:test";
import { projectDefaultFrame, projectIdsIn } from "./projects.ts";

test("the projects a shell snapshot names are the ids it lists, and other chunks name none", () => {
  const snapshot = { kind: "snapshot", snapshot: { threads: [], projects: [{ id: "p1", title: "one" }, { id: "p2" }] } };
  assert.deepEqual(projectIdsIn([snapshot]), ["p1", "p2"]);
  assert.deepEqual(projectIdsIn([{ kind: "project.updated", project: { id: "p3" } }]), []);
  assert.deepEqual(projectIdsIn([{ kind: "snapshot", snapshot: { threads: [] } }]), []);
});

test("a chunk that is not a list of values names no project, and a project with no id is skipped as malformed", () => {
  assert.deepEqual(projectIdsIn(undefined), []);
  assert.deepEqual(projectIdsIn("not a list"), []);
  assert.deepEqual(projectIdsIn([{ kind: "snapshot", snapshot: { projects: [{ title: "no id" }] } }]), []);
});

test("the default is set with the command T3 Code sends for a project's settings, with a worktree for new threads", () => {
  const frame = JSON.parse(projectDefaultFrame("agentbase-default-1", "p1"));
  assert.equal(frame._tag, "Request");
  assert.equal(frame.id, "agentbase-default-1");
  assert.equal(frame.tag, "projects.mutate");
  assert.equal(frame.payload.type, "project.update");
  assert.equal(frame.payload.projectId, "p1");
  assert.equal(frame.payload.defaultThreadEnvMode, "worktree");
  assert.equal(typeof frame.payload.commandId, "string");
});
