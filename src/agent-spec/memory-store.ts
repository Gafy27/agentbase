// In-memory AgentStore for tests and local use. Postgres (P1.2) replaces it in production.

import { DuplicateVersionError, type AgentStore, type VersionRecord } from "./apply.ts";
import type { SandboxRecord } from "./schema.ts";

export class MemoryAgentStore implements AgentStore {
  readonly rows: VersionRecord[] = [];
  readonly sandboxes: (SandboxRecord & { org: string; id: string })[] = [];

  async findSandbox(org: string, id: string): Promise<SandboxRecord | null> {
    return this.sandboxes.find((s) => s.org === org && s.id === id) ?? null;
  }

  async findVersion(org: string, agent: string, versionId: string): Promise<VersionRecord | null> {
    return this.rows.find((r) => r.org === org && r.agent === agent && r.versionId === versionId) ?? null;
  }

  async latestNumber(org: string, agent: string): Promise<number> {
    return this.rows.reduce((max, r) => (r.org === org && r.agent === agent && r.number > max ? r.number : max), 0);
  }

  async insertVersion(record: VersionRecord): Promise<void> {
    const clash = this.rows.find(
      (r) =>
        r.org === record.org &&
        r.agent === record.agent &&
        (r.versionId === record.versionId || r.number === record.number),
    );
    if (clash) {
      throw new DuplicateVersionError(`version ${record.versionId} or number ${record.number} already exists for ${record.agent}`);
    }
    this.rows.push({ ...record });
  }
}
