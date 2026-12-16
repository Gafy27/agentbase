import assert from "node:assert/strict";
import { test } from "node:test";
import { countWorking, isOrchestrationStream, isUserAction } from "./classify.ts";
import { Shell } from "./protocol.ts";

const call = (tag: string, payload: unknown = {}) => ({ _tag: "Request", tag, payload });

test("T3 Code's own calls, its reports and its pings are not requests for work", () => {
  const own = [
    call("server.reportClientActivity"),
    call("preview.reportStatus"),
    call("pullRequests.invalidate"),
    call("vcs.refreshBranch"),
    call("server.refreshProviders"),
    call("server.refreshProviders", { reloadSecrets: false }),
    call("server.discoverSourceControl"),
    call("server.searchAcpRegistry", { query: "" }),
    call("agentSessions.scan"),
    call("vcs.refreshStatus"),
    call("assets.createUrl"),
    call("filesystem.getMetadata"),
    call("preview.list"),
    call("pullRequests.summary"),
    call("pullRequests.checks"),
    call("orchestration.getThreadLinkMetadata"),
    call("orchestration.getOlderSettledThreads", { limit: 0 }),
    call("vcs.listRefs", { cwd: "/w", limit: 100 }),
    call("vcs.listRefs", { query: "main", limit: 10 }),
    call("review.getDiffPreview", { metadataOnly: true, sourceKind: "branch-range" }),
    call("orchestration.subscribeShell"),
    call("orchestration.subscribeThread"),
    call("subscribeVcsStatus"),
    call("orchestration.subscribePromptSuggestion"),
    call("subscribePreviewEvents"),
    call("server.getConfig"),
    call("projects.listEntries"),
    { _tag: "Ping" },
    { _tag: "Ack", requestId: "1" },
    { _tag: "Request" },
  ];
  for (const frame of own) assert.equal(isUserAction(frame), false, JSON.stringify(frame));
});

test("a person's requests for work count, including a probe in the shape a person sends", () => {
  const person = [
    call("orchestration.dispatchCommand"),
    call("terminal.write"),
    call("git.runStackedAction"),
    call("pullRequests.runAction"),
    call("server.refreshProviders", { reloadSecrets: true }),
    call("server.searchAcpRegistry", { query: "claude" }),
    call("some.method.the.rules.do.not.know"),
  ];
  for (const frame of person) assert.equal(isUserAction(frame), true, JSON.stringify(frame));
  // Reads (".list", ".get") are answered live but do not keep the sandbox awake, even when a person asks for them.
  assert.equal(isUserAction(call("vcs.listRefs", { cwd: "/w", query: "ma", limit: 100 })), false);
  assert.equal(isUserAction(call("review.getDiffPreview", { metadataOnly: true, sourceKind: "working-tree" })), false);
});

test("an orchestration stream is the shell or a thread's subscription, and nothing else", () => {
  assert.equal(isOrchestrationStream(call("orchestration.subscribeShell")), true);
  assert.equal(isOrchestrationStream(call("orchestration.subscribeThread")), true);
  assert.equal(isOrchestrationStream(call("orchestration.subscribeCommandOutput")), false);
  assert.equal(isOrchestrationStream({ _tag: "Chunk", tag: "orchestration.subscribeShell" }), false, "only a request opens one");
});

const shell = (threads: unknown[]) => Shell.parse({ threads });

test("a thread is at work with a run in flight, a live status, or a background task T3 waits on", () => {
  const threads = [
    { id: "idle", status: "idle", activeRunId: null },
    { id: "run", activeRunId: "r1" },
    { id: "status", status: "running" },
    { id: "approval", activeRunId: "r2", pendingRuntimeRequest: { kind: "approval" } },
    { id: "question", activeRunId: "r3", pendingRuntimeRequest: { kind: "user_input", blocking: false } },
    { id: "watch", pendingBackgroundTasks: [{ taskId: "pull-request-watch:1", awaited: false }] },
  ];
  // `run`, `status` and `question`: it works on past a question that does not block it.
  assert.equal(countWorking(shell(threads)), 3);
});

test("a run stopped at a request only a person answers does not count", () => {
  assert.equal(countWorking(shell([{ id: "a", activeRunId: "r", pendingRuntimeRequest: { kind: "approval" } }])), 0);
});

test("a background task counts, and a watched pull request counts only while its checks are awaited", () => {
  assert.equal(countWorking(shell([{ id: "t", pendingBackgroundTasks: [{ taskId: "bash:1" }] }])), 1);
  assert.equal(countWorking(shell([{ id: "w", pendingBackgroundTasks: [{ taskId: "pull-request-watch:1", awaited: true }] }])), 1);
  assert.equal(countWorking(shell([{ id: "w", pendingBackgroundTasks: [{ taskId: "pull-request-watch:1", awaited: false }] }])), 0);
});

test("a shell with no threads has none at work, and a shell without a thread list is refused", () => {
  assert.equal(countWorking(shell([])), 0);
  assert.equal(Shell.safeParse({}).success, false);
});
