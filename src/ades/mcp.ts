// The Composio tool entry a service ADE's agents get (src/composio/box.ts), placed in each agent's own default home on the machine's sandbox: the
// home the ADE runs the agent with (AgentProvider.home) and the file the agent reads its user-scope servers from (AgentProvider.homeMcp). The
// merge of that file is shared (src/agents/home-mcp.ts); this module decides and carries out the one change per agent.
//
// What a sync does for one agent, given the box's entry (null when no enabled tool is connected) and what the sandbox has:
// - No entry: an entry agentbase placed is removed. An entry it did not place (the person's, or the agent's) is left, and reported.
// - An entry, and none in the file: it is placed.
// - An entry, and the same one there: nothing is written; the record of what was placed is made when it is missing.
// - An entry agentbase placed before (its record matches the file's entry): it is replaced. A session's refresh is this case.
// - An entry changed outside agentbase: it is not overwritten; the sync reports it, and the next due sync tries again.
// - A file that does not parse, or an edit that would change more than the entry: refused, and nothing is written.
// A write happens only while the file is still the one read (compare-and-swap), so an agent's own write in between is not overwritten.
// The record of what was placed is a hash of the entry, never the entry, so no credential is kept outside the file.
//
// The credential goes to the sandbox as base64 in one command, and the file is written 0600 under umask 077 by a rename. Nothing here logs a
// file, a header, a command or a credential: a failure is reported with the secrets taken out (`redact`).

import { createHash } from "node:crypto";
import { AGENT_LIST } from "../agents/registry.ts";
import type { AgentProvider, HomeMcp, HomeMcpServer } from "../agents/agent.ts";
import { entryHash, entryIn, HomeFileError, withEntry } from "../agents/home-mcp.ts";
import { boxToolsReport, type ComposioSettings } from "../composio/box.ts";
import type { ToolRouter } from "../composio/port.ts";
import { quote } from "../sandbox/shell.ts";
import type { MachineRow } from "../storage/entities.ts";
import type { Db } from "../storage/store.ts";

/** Where the sandbox keeps, per agent, the hash of the entry agentbase placed: how it tells its own entry from one changed outside. */
const MARK_DIR = '"$HOME/.agentbase/home-mcp"';
const READ_MARK = "agentbase-home-mcp";
const DONE_MARK = "agentbase-home-mcp-done";
/** The hash a write expects of a file that does not exist. */
const NONE = "none";
/** The longest message a failure is reported with. */
const MESSAGE_CHARS = 300;

/** An agent that takes MCP servers in its default home. */
export type ManagedAgent = AgentProvider & { homeMcp: HomeMcp };

/** The agents that take MCP servers in their default home. The rest are reported as taking no tools. */
export const managedAgents = (agents: readonly AgentProvider[] = AGENT_LIST): ManagedAgent[] =>
  agents.filter((a): a is ManagedAgent => a.homeMcp !== undefined);

const homeOf = (agent: AgentProvider) => `"$HOME/${agent.home.dir}"`;
const markOf = (agent: AgentProvider) => `${MARK_DIR}/${agent.name}`;
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** What the sandbox has for one agent: its config file (null when there is none) and the entry hash agentbase placed (null when none). */
export interface Found { file: string | null; mark: string | null }

/**
 * The command that prints, per agent, its config file and its record, each as base64 on one line, with a leading `-` so an empty one is still a
 * field. It always exits 0: a file it cannot read is reported as missing.
 */
export function readScript(agents: readonly ManagedAgent[]): string {
  const lines = agents.map((agent) => {
    const file = `${homeOf(agent)}/${agent.homeMcp.file}`;
    const field = (path: string) => `$(if [ -f ${path} ]; then base64 < ${path} 2>/dev/null | tr -d '\\n'; fi)`;
    return `printf '${READ_MARK} %s %s %s\\n' ${quote(agent.name)} "-${field(file)}" "-${field(markOf(agent))}"`;
  });
  return [...lines, "true"].join("\n");
}

/** The read's result, by agent name. An agent the output does not name has no file and no record. */
export function parseRead(out: string): Map<string, Found> {
  const found = new Map<string, Found>();
  const text = (field: string | undefined) => (field === undefined || field === "-" ? null : Buffer.from(field.slice(1), "base64").toString("utf8"));
  for (const line of out.split("\n")) {
    const [mark, name, file, record] = line.trim().split(" ");
    if (mark !== READ_MARK || name === undefined) continue;
    found.set(name, { file: text(file), mark: text(record)?.trim() || null });
  }
  return found;
}

/** What to do for one agent. `expect` is the hash of the file as read (NONE when there was none): a write happens only while it still is. */
export type Step =
  | { kind: "none" }
  /** The file holds the entry already; only the record of it is missing or old. */
  | { kind: "mark"; mark: string }
  /** The new file text. `mark` is the record after it: null when the entry is removed. */
  | { kind: "write"; text: string; expect: string; mark: string | null }
  /** The entry is not agentbase's to change: left as it is, and reported. */
  | { kind: "conflict"; reason: string }
  /** The file cannot be edited safely: nothing is written, and the reason says why. */
  | { kind: "refused"; reason: string };

const CONFLICT_REASON = "the entry was changed outside agentbase, so it is left as it is";

/** The step for one agent. Pure: the rules are at the top of this file. `desired` is the box's entry, or null when none is connected. */
export function decideHome(agent: ManagedAgent, name: string, desired: HomeMcpServer | null, found: Found): Step {
  const spec = agent.homeMcp;
  const expect = found.file === null ? NONE : sha(found.file);
  try {
    const existing = entryIn(spec, found.file, name);
    const ours = existing !== undefined && found.mark !== null && found.mark === entryHash(existing);
    if (desired === null) {
      if (existing === undefined) return { kind: "none" };
      if (!ours) return { kind: "conflict", reason: CONFLICT_REASON };
      return { kind: "write", text: withEntry(spec, found.file, name, null), expect, mark: null };
    }
    const value = spec.entry(desired);
    const want = entryHash(value);
    if (existing !== undefined && entryHash(existing) === want) {
      return found.mark === want ? { kind: "none" } : { kind: "mark", mark: want };
    }
    if (existing !== undefined && !ours) return { kind: "conflict", reason: CONFLICT_REASON };
    return { kind: "write", text: withEntry(spec, found.file, name, value), expect, mark: want };
  } catch (err) {
    if (err instanceof HomeFileError) return { kind: "refused", reason: err.message };
    throw err;
  }
}

/** The command that carries out the steps that write to the sandbox, each only while its file is still the one read. Empty when none do. */
export function writeScript(steps: readonly { agent: ManagedAgent; step: Step }[], fileMode: string): string {
  const parts = steps.flatMap(({ agent, step }) => {
    if (step.kind !== "write" && step.kind !== "mark") return [];
    const name = quote(agent.name);
    const mark = markOf(agent);
    if (step.kind === "mark") {
      return [`(umask 077; mkdir -p ${MARK_DIR} && printf %s ${step.mark} > ${mark} && echo ${DONE_MARK} ${name} mark || echo ${DONE_MARK} ${name} failed)`];
    }
    const dir = homeOf(agent);
    const file = `${dir}/${agent.homeMcp.file}`;
    const tmp = `${dir}/.${agent.homeMcp.file}.agentbase-$$`;
    const current = `$(if [ -f ${file} ]; then sha256sum < ${file} | cut -c1-64; else echo ${NONE}; fi)`;
    const record = step.mark === null ? `rm -f ${mark}` : `printf %s ${step.mark} > ${mark}`;
    const act = `printf %s ${quote(b64(step.text))} | base64 -d > ${tmp} && chmod ${fileMode} ${tmp} && mv -f ${tmp} ${file} && ${record}`;
    return [
      `(umask 077; mkdir -p ${dir} ${MARK_DIR} && if [ "${current}" = ${step.expect} ]; then { ${act}; } && echo ${DONE_MARK} ${name} write || { rm -f ${tmp}; echo ${DONE_MARK} ${name} failed; }; else echo ${DONE_MARK} ${name} moved; fi)`,
    ];
  });
  return parts.length === 0 ? "" : [...parts, "true"].join("\n");
}

/** What the sandbox reported for each agent that was written: `write`, `mark`, `failed` or `moved` (a file that changed in between). */
function parseDone(out: string): Map<string, string> {
  const done = new Map<string, string>();
  for (const line of out.split("\n")) {
    const [mark, name, outcome] = line.trim().split(" ");
    if (mark === DONE_MARK && name !== undefined && outcome !== undefined) done.set(name, outcome);
  }
  return done;
}

/** What a sync did for one agent. `failed` is a write that did not land (it is tried again); `reason` is set when the agent was left alone. */
export interface AgentOutcome { agent: string; kind: Step["kind"]; failed: boolean; reason: string | null; placed: boolean }

export interface ToolSyncResult {
  /** The toolkits the box's entry gives, and those enabled but not connected. */
  toolkits: string[];
  unconnected: string[];
  /** The agents that take no MCP servers in their default home: reported, not failed. */
  skipped: string[];
  outcomes: AgentOutcome[];
}

export interface ToolSyncInput {
  db: Db;
  user: string;
  machine: MachineRow;
  /** Runs a command on the machine's sandbox as its user, and returns its output. */
  run: (command: string) => Promise<string>;
  router: ToolRouter;
  settings: ComposioSettings;
  /** The mode of the config file (config `composio.homeFileMode`). */
  fileMode: string;
  now?: Date;
}

/**
 * Brings the box's entry in each managed agent's default home in step with the enabled, connected tools. It runs the read, decides per agent,
 * then the one write script. Throws when the session cannot be made or the sandbox cannot be read; the caller records that, redacted.
 */
export async function syncMachineTools(i: ToolSyncInput, agents: readonly AgentProvider[] = AGENT_LIST): Promise<ToolSyncResult> {
  const managed = managedAgents(agents);
  const box = await boxToolsReport({
    db: i.db, router: i.router, settings: i.settings, user: i.user, machine: i.machine,
    agentTakesTools: managed.length > 0, agentLabel: "the service ADE's agents", now: i.now,
  });
  const found = parseRead(await i.run(readScript(managed)));
  const steps = managed.map((agent) => ({
    agent,
    step: decideHome(agent, i.settings.serverName, box.entry, found.get(agent.name) ?? { file: null, mark: null }),
  }));
  const script = writeScript(steps, i.fileMode);
  const done = script === "" ? new Map<string, string>() : parseDone(await i.run(script));
  const outcomes = steps.map(({ agent, step }): AgentOutcome => {
    const outcome = done.get(agent.name);
    const failed = (step.kind === "write" || step.kind === "mark") && outcome !== "write" && outcome !== "mark";
    const had = found.get(agent.name)?.mark ?? null;
    // Whether the agent's file holds agentbase's entry after this sync: what a write or a record made it, or, for a step that wrote nothing,
    // the box has an entry (none) or the entry agentbase placed is still there (conflict, refused).
    const placed = step.kind === "write" ? step.mark !== null && !failed
      : step.kind === "mark" ? !failed
        : step.kind === "none" ? box.entry !== null
          : had !== null;
    return {
      agent: agent.name,
      kind: step.kind,
      failed,
      reason: step.kind === "conflict" || step.kind === "refused" ? step.reason : failed ? `the write did not land on the sandbox (${outcome ?? "no answer"})` : null,
      placed,
    };
  });
  return { toolkits: box.toolkits, unconnected: box.unconnected, skipped: agents.filter((a) => a.homeMcp === undefined).map((a) => a.label), outcomes };
}

/** A failure's message with each secret taken out and the length bounded. Secrets are the box's headers and session URL. */
export function redact(err: unknown, secrets: readonly string[]): string {
  let message = err instanceof Error ? err.message : String(err);
  for (const secret of secrets) if (secret.length > 0) message = message.split(secret).join("[redacted]");
  return message.slice(0, MESSAGE_CHARS);
}

const locks = new Map<string, Promise<void>>();

/**
 * Runs `fn` once the previous work on this machine is done, so two syncs of one machine never interleave. The lock is per process; the
 * compare-and-swap in the write covers a write made by the agent itself.
 */
export function withMachineLock<T>(machine: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(machine) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  locks.set(machine, tail);
  void tail.then(() => {
    if (locks.get(machine) === tail) locks.delete(machine);
  });
  return run;
}
