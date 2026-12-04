// The apply service (P1.1 D3-D5, G2, G3).
//
// Apply validates first, so an invalid file stores nothing. It then hashes the canonical
// form and looks for that version under the agent's name. A known version returns its
// existing number. A new one gets the next number. The storage behind AgentStore is P1.2;
// this module only states what it needs.

import { harnessIssues } from "../harness/issues.ts";
import { canonicalSpec } from "./canonical.ts";
import { parseAgentSpec, type AgentSpec, type Harness, type SpecIssue } from "./schema.ts";

export interface VersionRecord {
  org: string;
  agent: string;
  number: number;
  versionId: string;
  /** Canonical JSON text (what the hash covers). */
  canonical: string;
  /** The original YAML text, kept for `automation list` and later `show`. */
  yaml: string;
  createdAt: string;
}

/** Thrown by insertVersion when (org, agent, versionId) or (org, agent, number) already exists. */
export class DuplicateVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuplicateVersionError";
  }
}

export interface AgentStore {
  findVersion(org: string, agent: string, versionId: string): Promise<VersionRecord | null>;
  /** Highest version number for the agent, or 0 when it has none. */
  latestNumber(org: string, agent: string): Promise<number>;
  /** Must reject with DuplicateVersionError on a unique-key conflict, so concurrent applies cannot duplicate a version. */
  insertVersion(record: VersionRecord): Promise<void>;
  /** The harness of an enabled model with this id, or null when there is none (P14.1 D11). */
  modelHarness(id: string): Promise<Harness | null>;
}

export type ApplyResult =
  | { ok: true; created: boolean; agent: string; version: number; versionId: string }
  | { ok: false; errors: SpecIssue[] };

const MAX_ATTEMPTS = 3;

/** P14.1 D11: an automation's model must be an enabled one, and its harness, when named, must be that model's. */
async function modelIssues(store: AgentStore, { run }: AgentSpec): Promise<SpecIssue[]> {
  if (run?.model === undefined) return [];
  const harness = await store.modelHarness(run.model.id);
  if (harness === null) return [{ path: "run.model.id", message: `${run.model.id} is not an enabled model` }];
  if (run.harness !== undefined && run.harness !== harness) return [{ path: "run.harness", message: `${run.model.id} runs on ${harness}, not ${run.harness}` }];
  return [];
}

export async function applyAgentSpec(
  store: AgentStore,
  org: string,
  yaml: string,
  now: () => Date = () => new Date(),
): Promise<ApplyResult> {
  const parsed = parseAgentSpec(yaml);
  if (!parsed.ok) return { ok: false, errors: parsed.issues };
  const unsupported = [...harnessIssues(parsed.spec), ...(await modelIssues(store, parsed.spec))];
  if (unsupported.length > 0) return { ok: false, errors: unsupported };

  const { text, versionId } = canonicalSpec(parsed.spec);
  const agent = parsed.spec.agent.name;

  for (let attempt = 1; ; attempt++) {
    const existing = await store.findVersion(org, agent, versionId);
    if (existing) {
      return { ok: true, created: false, agent, version: existing.number, versionId };
    }

    const number = (await store.latestNumber(org, agent)) + 1;
    try {
      await store.insertVersion({
        org,
        agent,
        number,
        versionId,
        canonical: text,
        yaml,
        createdAt: now().toISOString(),
      });
      return { ok: true, created: true, agent, version: number, versionId };
    } catch (err) {
      // Another apply won the race. Look again: it is either the same version (return it)
      // or a different one (take the next number).
      if (!(err instanceof DuplicateVersionError) || attempt >= MAX_ATTEMPTS) throw err;
    }
  }
}
