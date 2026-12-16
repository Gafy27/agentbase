// Ported from t3boat (https://github.com/paukraft/t3boat), MIT License, Copyright (c) 2026 Pau Kraft: the lists and rules of its
// classify.rs (what T3 Code calls on its own, and what a person asks for) and its runtime.rs (which threads are at work). The relay
// holds the sandbox only for what these rules call a person's request and for an agent at work (relay.ts).

import { z } from "zod";
import type { Shell } from "./protocol.ts";

/** A downstream message's RPC frame, as far as the rules read it. */
export interface Call {
  _tag: string;
  tag?: string | undefined;
  payload?: unknown;
}

/** The orchestration streams: their changes after the snapshot are the state of the agents and of the chats, so they hold the sandbox. */
const ORCHESTRATION_STREAMS = ["orchestration.subscribeShell", "orchestration.subscribeThread"];

/** Fire-and-forget signals: no answer is waited for, and nothing is done that a person asked for. */
const VOID_SIGNALS = ["pullRequests.invalidate", "vcs.refreshBranch"];

/** Calls T3 Code makes on its own, not for a person. They neither hold the sandbox awake nor wake it. */
const BACKGROUND_PROBES = [
  "server.refreshProviders",
  "server.discoverSourceControl",
  "server.searchAcpRegistry",
  "agentSessions.scan",
  "vcs.refreshStatus",
  "assets.createUrl",
  "filesystem.getMetadata",
];

/** Calls T3 Code makes on its own to show around a chat: its preview tabs, its pull request's summary and checks, its linked chat. */
const SIDE_INFO = ["preview.list", "pullRequests.summary", "pullRequests.checks", "orchestration.getThreadLinkMetadata"];

/** A call's payload, read field by field. A payload that is not an object has no fields. */
const Payload = z.record(z.string(), z.unknown()).catch({});
type Payload = z.output<typeof Payload>;

type ShellThread = z.output<typeof Shell>["threads"][number];
type ShellState = z.output<typeof Shell>;

/** The statuses of a thread whose run is in progress. */
const LIVE_STATUSES = ["queued", "preparing", "starting", "running", "waiting"];

const isNull = (value: unknown): value is null | undefined => value === null || value === undefined;

/** A stream that is held open and told of changes, not a request for work. */
const isSubscription = (tag: string): boolean => tag.startsWith("subscribe") || tag.includes(".subscribe");

/** A read: it asks for what is already there. */
const isRead = (tag: string): boolean => tag.includes(".list") || tag.includes(".get");

function isBackgroundProbe(tag: string, payload: Payload): boolean {
  if (!BACKGROUND_PROBES.includes(tag)) return false;
  // The registry is listed with an empty query, and searched with a typed one. reloadSecrets is set only by the Refresh button of the
  // provider settings, which is a person's request.
  if (tag === "server.searchAcpRegistry") return payload.query === "";
  if (tag === "server.refreshProviders") return payload.reloadSecrets !== true;
  return true;
}

function isSideInfo(tag: string, payload: Payload): boolean {
  if (SIDE_INFO.includes(tag)) return true;
  switch (tag) {
    // The count of older chats: "Show more" asks for them with a limit.
    case "orchestration.getOlderSettledThreads":
      return payload.limit === 0;
    // The lookup of a chat's own branch (a query with limit 10). A search, a further page or a worktree's branch check is a person's.
    case "vcs.listRefs":
      return isNull(payload.cursor) && (isNull(payload.query) || payload.limit === 10);
    // The changed-files count of a branch. The files of a commit, or of a diff someone opens, are a person's.
    case "review.getDiffPreview":
      return payload.metadataOnly === true && payload.sourceKind === "branch-range";
    default:
      return false;
  }
}

/**
 * Whether a call from T3 Code is a request for work by a person. Only these keep the sandbox held, and only these wake it while it is
 * released. A report, a probe, side information, a subscription, a read, or a ping or acknowledgement is not one.
 */
export function isUserAction(call: Call): boolean {
  if (call._tag !== "Request" || call.tag === undefined) return false;
  const { tag } = call;
  if (tag.includes(".report") || VOID_SIGNALS.includes(tag) || isSubscription(tag) || isRead(tag)) return false;
  const payload = Payload.parse(call.payload);
  return !isBackgroundProbe(tag, payload) && !isSideInfo(tag, payload);
}

/** Whether a call opens one of the orchestration streams, whose changes are state. */
export function isOrchestrationStream(call: Call): boolean {
  return call._tag === "Request" && call.tag !== undefined && ORCHESTRATION_STREAMS.includes(call.tag);
}

/**
 * How many threads of T3's shell have an agent at work: a run in flight, a background task T3 waits on, or a live status. A run stopped
 * at a prompt only a person answers does not count, and a watched pull request counts only while its checks are awaited.
 */
export function countWorking(shell: ShellState): number {
  return shell.threads.filter(isWorking).length;
}

function isWorking(thread: ShellThread): boolean {
  const live = typeof thread.status === "string" && LIVE_STATUSES.includes(thread.status);
  const running = !isNull(thread.activeRunId) || !isNull(thread.activityRunStatus) || live;
  // A watched pull request is a task T3 lists while its checks run. Any other background task is work.
  const holds = (thread.pendingBackgroundTasks ?? []).some((task) => {
    const watch = task.taskId?.startsWith("pull-request-watch:") === true;
    return !(watch && task.awaited !== true);
  });
  return holds || (running && !waitsOnPerson(thread));
}

/**
 * Whether a run is stopped at a request only a person answers (runtime.rs's waits_on_person). A non-blocking request, an auth refresh, a
 * dynamic tool call, a request marked userOnly and a delegated thread's question do not stop it, so such a run still counts as working.
 */
function waitsOnPerson(thread: ShellThread): boolean {
  const request = thread.pendingRuntimeRequest;
  if (isNull(request) || request.blocking === false) return false;
  if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") return false;
  if (request.userOnly === true) return false;
  const delegated = thread.lineage?.relationshipToParent === "subagent" || !isNull(thread.delegatedFrom);
  return !(delegated && request.kind === "user_input");
}
