// In-memory sandbox and harness for tests. A started process writes one scripted line to its log per read, so a test
// can stop a worker part-way through a turn.

import { z } from "zod";
import { EventKind } from "../storage/entities.ts";
import { parser } from "../harness/parser.ts";
import { SandboxGoneError, type HarnessAdapter, type SandboxAdapter } from "./ports.ts";

export class FakeSandbox implements SandboxAdapter {
  imageTag = "fake-1";
  boxes = new Map<string, { tag: string; state: "running" | "paused" }>();
  files = new Map<string, Buffer>();
  pending = new Map<string, string[]>();
  commands: string[] = [];
  scripts: string[][] = [];
  calls: string[] = [];
  reads = 0;
  onRead: (reads: number) => Promise<void> | void = () => {};
  crashAfterCreate = false;
  /** Set by a test for a provider that builds its base image (P6.1). */
  ensureImage?: SandboxAdapter["ensureImage"];

  async create(_spec: unknown, tag: string) {
    const id = `box-${this.boxes.size + 1}`;
    this.boxes.set(id, { tag, state: "running" });
    if (this.crashAfterCreate) throw new Error("worker died after create");
    return id;
  }
  async list() { return [...this.boxes].map(([id, b]) => ({ id, tag: b.tag })); }
  async start(id: string, command: string, key: string) {
    this.commands.push(command);
    const logPath = `/logs/${key}.log`;
    this.files.set(logPath, Buffer.alloc(0));
    this.pending.set(`${id}:${key}`, [...(this.scripts.shift() ?? [])]);
    return { pid: key, logPath };
  }
  async poll(id: string, pid: string, path: string, offset: number) {
    const alive = (this.pending.get(`${id}:${pid}`)?.length ?? 0) > 0;
    await this.onRead(++this.reads);
    const next = this.pending.get(`${id}:${path.split("/").pop()!.replace(".log", "")}`)?.shift();
    if (next !== undefined) this.files.set(path, Buffer.concat([this.files.get(path)!, Buffer.from(next + "\n")]));
    return { alive, chunk: this.files.get(path)!.subarray(offset) };
  }
  async kill(id: string, pid: string) { this.pending.delete(`${id}:${pid}`); this.calls.push(`kill ${pid}`); }
  async suspend(id: string) { this.boxes.get(id)!.state = "paused"; this.calls.push(`suspend ${id}`); }
  async resume(id: string) {
    const box = this.boxes.get(id);
    if (!box) throw new SandboxGoneError(`sandbox ${id} is gone`);
    box.state = "running";
    this.calls.push(`resume ${id}`);
  }
  async destroy(id: string) { this.boxes.delete(id); this.calls.push(`destroy ${id}`); }
}

const Line = z.object({ kind: EventKind, payload: z.record(z.string(), z.unknown()).default({}), harness_session_id: z.string().optional() });

/** A harness whose output lines are already JSON in the shape HarnessLine has. */
export const fakeHarness: HarnessAdapter = {
  command: (spec, launch) => `run ${spec.run.model.id} ${launch.mode === "turn" ? `${launch.resumeId ?? "new"} ${launch.prompt}` : "interactive"}`,
  parse: parser(Line, (l) => l),
};

export const line = (kind: string, payload: object = {}, harness_session_id?: string) => JSON.stringify({ kind, payload, harness_session_id });
