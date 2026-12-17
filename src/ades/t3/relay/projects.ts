// The project default the relay sets on each T3 project it meets: `worktree`, so every new thread gets its own git worktree and agent
// (src/ades/t3/relay/relay.ts). T3 keeps this default per project and the threads it starts follow it. A folder that is not a git
// repository keeps the project folder, so the default is safe there too (checked on T3 0.1.16). The relay sets it once per project and
// remembers which ones, so a later choice made in T3 Code is not overwritten.

import { randomUUID } from "node:crypto";
import { z } from "zod";

/** The default the relay sets: a new thread runs in its own git worktree. */
export const THREAD_ENV_MODE = "worktree";

/** The ids the relay has set the default on, as its store keeps them between starts. */
export const AppliedProjects = z.array(z.string().min(1));

/** A chunk of T3's shell stream, read as far as the project ids: a snapshot names every project it holds. Anything else passes unread. */
const ShellValues = z.array(
  z.looseObject({
    kind: z.string().optional(),
    snapshot: z.looseObject({ projects: z.array(z.looseObject({ id: z.string().min(1) })).optional() }).optional(),
  }),
);

/** The ids of the projects a shell chunk's snapshots name. A chunk with no snapshot names none. */
export function projectIdsIn(values: unknown): string[] {
  const parsed = ShellValues.safeParse(values);
  if (!parsed.success) return [];
  return parsed.data.flatMap((value) => (value.kind === "snapshot" ? (value.snapshot?.projects ?? []).map((project) => project.id) : []));
}

/** The RPC frame that sets the default on one project: the command T3 Code's own project settings send (`projects.mutate`). */
export function projectDefaultFrame(requestId: string, projectId: string): string {
  return JSON.stringify({
    _tag: "Request",
    id: requestId,
    tag: "projects.mutate",
    payload: { type: "project.update", commandId: randomUUID(), projectId, defaultThreadEnvMode: THREAD_ENV_MODE },
    headers: [],
  });
}
