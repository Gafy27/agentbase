// A session is one task (P19.6). Its state is kept under `sessions/<id>/state`. In the sandbox each session has its own HOME, so its work
// root (`$HOME/work`) and its agent's config (`$HOME/.<agent dir>`) are its own, at paths that never change. Runs of one session share its
// HOME, so the agent resumes that session's conversation and no other.

import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { type AgentProvider } from '../agents/agent.ts';
import { LEGACY_AGENT } from '../agents/registry.ts';
import { MachineName } from './provider.ts';

/** A session id goes into a sandbox path and a file name, so only lowercase letters, digits and `-`. */
export const SessionId = z.string().regex(/^[a-z0-9-]{8,64}$/);

export const SessionRecord = z.object({
  id: SessionId,
  machine: MachineName,
  created: z.string().datetime(),
  /** The task's git branch. Null until the clone step records one. */
  branch: z.string().min(1).nullable(),
  /** Whether the session's agent config has been uploaded into its sandbox HOME. It is uploaded once, on the session's first run. */
  homeSeeded: z.boolean(),
  /** The agent the session runs (src/agents/registry.ts). A session recorded before agents existed ran Claude Code. */
  agent: z.string().min(1).default(LEGACY_AGENT),
});
export type SessionRecord = z.infer<typeof SessionRecord>;

export const sessionRoot = (root: string, id: string): string => join(root, 'sessions', id);
export const stateDir = (root: string, id: string): string => join(sessionRoot(root, id), 'state');
/** The agent config the session's sandbox HOME is seeded with (`.<agent dir>`). It is uploaded once, on the session's first run. */
export const localAgentDir = (root: string, id: string, dir: string): string => join(stateDir(root, id), 'seed', `.${dir}`);
const recordFile = (root: string, id: string): string => join(stateDir(root, id), 'session.json');

/** Creates a session's folders and record. The seed is copied from the agent's templates. Nothing here overwrites an existing session. */
export async function createSession(root: string, machine: string, id: string, agent: AgentProvider): Promise<SessionRecord> {
  SessionId.parse(id);
  const seed = localAgentDir(root, id, agent.dir);
  await mkdir(seed, { recursive: true, mode: 0o700 });
  if (agent.templates) {
    const templates = fileURLToPath(agent.templates);
    for (const file of await readdir(templates)) await copyFile(join(templates, file), join(seed, file));
  }
  const record: SessionRecord = {
    id,
    machine: MachineName.parse(machine),
    created: new Date().toISOString(),
    branch: null,
    homeSeeded: false,
    agent: agent.name,
  };
  await saveSession(root, record);
  return record;
}

export async function saveSession(root: string, record: SessionRecord): Promise<void> {
  await writeFile(recordFile(root, record.id), `${JSON.stringify(SessionRecord.parse(record))}\n`, { mode: 0o600 });
}

/** A session by id, which must belong to `machine`. */
export async function loadSession(root: string, id: string, machine: string): Promise<SessionRecord> {
  const raw = await readFile(recordFile(root, SessionId.parse(id)), 'utf8').catch(() => undefined);
  if (raw === undefined) throw new Error(`no session ${id} on this computer`);
  const record = SessionRecord.parse(JSON.parse(raw));
  if (record.machine !== machine) throw new Error(`session ${id} belongs to machine ${record.machine}, not ${machine}`);
  return record;
}

export const newSessionId = (): string => randomUUID();
