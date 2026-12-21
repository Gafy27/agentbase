// The sync of the model logins a service ADE's agents run on, shared by the local server (src/ades/logins.ts) and the Worker
// (cloud/src/ades.ts). T3 starts claude and codex itself, and grok as the provider src/ades/t3/providers.cjs adds. The stored login
// (src/agents/login.ts) is the one source: agentbase copies it into each agent's own default home on the sandbox, which the ADE's launcher
// makes the agents use (src/ades/core.ts), and takes back a login the agent refreshed there, so the store and the sandbox never drift apart.
//
// Which copy wins, per agent, when they differ (`decide`):
// - The file is missing or is not this agent's login: the stored login is placed.
// - Agentbase placed the file and it is unchanged, so the stored login changed (a new connect, or a session's refresh): it is placed.
// - The file changed and the stored login is still the one agentbase placed (the agent refreshed it): the file is stored, compare-and-swap.
// - Both changed, or agentbase never placed this file: the stored login wins.
// - No stored login: a file agentbase placed is removed; a file it did not place is left alone.
// A key or a home set in the ADE's own provider settings is not touched, and wins over all of this: the ADE sets it on the agent it starts.
//
// The login text goes into the sandbox as base64 in one command, as every session's login does (src/agents/files.ts), and is written 0600
// under umask 077 by a rename, so the agent never reads half a file. A write happens only while the file is still the one read, so an agent's
// refresh in between is not overwritten. Nothing here logs a login, a file or a command.
//
// This module reads and writes no store itself: the caller gives `AdeLoginStore`, which opens and seals the logins. Nothing here needs a database
// or a node-only module beyond node:crypto, which both hosts have.

import { createHash } from "node:crypto";
import type { ModelProvider } from "../credentials/credentials.ts";
import type { LoginShape } from "../agents/login-shapes.ts";
import { quote } from "../sandbox/shell.ts";

/** Where agentbase keeps, per agent, the hash of the login file it last placed: how it tells its own copy from an agent's refresh. */
const MARK_DIR = '"$HOME/.agentbase/ade-logins"';
const READ_MARK = "agentbase-ade-login";
const DONE_MARK = "agentbase-ade-login-done";
/** The hash a write expects of a file that does not exist. */
const NONE = "none";

const homeOf = (agent: LoginShape) => `"$HOME/${agent.home.dir}"`;
const markOf = (agent: LoginShape) => `${MARK_DIR}/${agent.name}`;
export const hashOf = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** What the sandbox has for one agent: its login file (null when there is none) and the hash agentbase last placed (null when none). */
export interface Found { file: string | null; placed: string | null }

/**
 * The command that prints, per agent, its login file and the hash agentbase placed, each as base64 on one line. It always exits 0: a file it
 * cannot read is reported as missing.
 */
export function readScript(agents: readonly LoginShape[]): string {
  const lines = agents.map((a) => {
    const file = `${homeOf(a)}/${a.login.file}`;
    const field = (path: string) => `$(if [ -f ${path} ]; then base64 < ${path} 2>/dev/null | tr -d '\\n'; fi)`;
    return `printf '${READ_MARK} %s %s %s\\n' ${quote(a.name)} "-${field(file)}" "-${field(markOf(a))}"`;
  });
  return [...lines, "true"].join("\n");
}

/** The read's result, by agent name. An agent the output does not name is missing. */
export function parseRead(out: string): Map<string, Found> {
  const found = new Map<string, Found>();
  const text = (field: string | undefined) => (field === undefined || field === "-" ? null : Buffer.from(field.slice(1), "base64").toString("utf8"));
  for (const line of out.split("\n")) {
    const [mark, name, file, placed] = line.trim().split(" ");
    if (mark !== READ_MARK || name === undefined) continue;
    found.set(name, { file: text(file), placed: text(placed)?.trim() || null });
  }
  return found;
}

/** What to do for one agent. `expect` is the hash of the file as read (NONE when there was none): a write happens only while it still is. */
export type Step =
  | { kind: "none" }
  | { kind: "place"; text: string; expect: string }
  | { kind: "remove"; expect: string }
  /** The agent refreshed the file: store it, and record it as placed (it is the stored login from now on). */
  | { kind: "store"; text: string; expect: string }
  /** The file is the stored login already; only the record of what was placed is missing or old. */
  | { kind: "mark"; expect: string };

const loginIn = (agent: LoginShape, text: string | null): boolean => {
  if (text === null || !text.trim()) return false;
  try {
    agent.login.parse(text);
    agent.login.tokenOf(text);
    return true;
  } catch {
    return false;
  }
};

/** The step for one agent, from the stored login (null when there is none) and what the sandbox has. Pure: see the rules at the top. */
export function decide(agent: LoginShape, stored: string | null, found: Found): Step {
  const { file, placed } = found;
  const expect = file === null ? NONE : hashOf(file);
  if (stored === null) return file !== null && placed !== null && expect === placed ? { kind: "remove", expect } : { kind: "none" };
  if (!loginIn(agent, file)) return { kind: "place", text: stored, expect };
  if (agent.login.tokenOf(file!) === agent.login.tokenOf(stored)) return placed === expect ? { kind: "none" } : { kind: "mark", expect };
  if (placed === expect) return { kind: "place", text: stored, expect };
  if (placed === hashOf(stored)) return { kind: "store", text: file!, expect };
  return { kind: "place", text: stored, expect };
}

/** The command that carries out the steps that write to the sandbox, each only while its file is still the one read. Empty when none do. */
export function writeScript(steps: readonly { agent: LoginShape; step: Step }[]): string {
  const parts = steps.flatMap(({ agent, step }) => {
    if (step.kind === "none") return [];
    const dir = homeOf(agent);
    const file = `${dir}/${agent.login.file}`;
    const tmp = `${dir}/.${agent.login.file}.agentbase-${"$$"}`;
    const mark = markOf(agent);
    const current = `$(if [ -f ${file} ]; then sha256sum < ${file} | cut -c1-64; else echo ${NONE}; fi)`;
    let act: string;
    if (step.kind === "place") {
      // The rename is the atomic way in. A file that is a mount (boxd serves its agents' logins that way) cannot be renamed over,
      // so the text is written into it instead; the write is then as complete as the mount takes it.
      act = `printf %s ${quote(b64(step.text))} | base64 -d > ${tmp} && chmod 600 ${tmp} && { mv -f ${tmp} ${file} 2>/dev/null || { cat ${tmp} > ${file} && chmod 600 ${file} && rm -f ${tmp}; }; } && printf %s ${hashOf(step.text)} > ${mark}`;
    } else if (step.kind === "remove") {
      act = `rm -f ${file} ${mark}`;
    } else {
      // store and mark: the file stays as it is, and is recorded as the one placed.
      act = `printf %s ${step.expect} > ${mark}`;
    }
    const name = quote(agent.name);
    return [
      `(umask 077; mkdir -p ${dir} ${MARK_DIR} && if [ "${current}" = ${step.expect} ]; then { ${act}; } && echo ${DONE_MARK} ${name} ${step.kind} || { rm -f ${tmp}; echo ${DONE_MARK} ${name} failed; }; else echo ${DONE_MARK} ${name} moved; fi)`,
    ];
  });
  return parts.length === 0 ? "" : [...parts, "true"].join("\n");
}

/** A stored login as the sync reads it: its text, and the sealed value it was read from (the compare-and-swap's expected value). */
export interface StoredLogin {
  plain: string;
  expected: Uint8Array;
}

/**
 * Where the sync reads and writes the stored logins: the local database, or the Worker's User object. The store opens and seals the logins;
 * the sync sees only the text. `replace` is a compare-and-swap on `expected`: it stores `text` only while the stored value is still `expected`,
 * and returns whether it did.
 */
export interface AdeLoginStore {
  read(provider: ModelProvider): Promise<StoredLogin | null>;
  replace(provider: ModelProvider, expected: Uint8Array, text: string): Promise<boolean>;
}

/** What a sync did, per agent: the step, and whether the sandbox carried it out (a file that moved in between is left for the next sync). */
export interface Synced { agent: string; step: Step["kind"]; done: boolean }

/**
 * Brings the logins of the ADE agents on one sandbox in step with the store, by the rules at the top. `run` runs a command on the sandbox as
 * its user. Returns what each agent's step was; throws when the sandbox cannot be read, with no login in the message.
 */
export async function syncLogins(store: AdeLoginStore, run: (command: string) => Promise<string>, agents: readonly LoginShape[]): Promise<Synced[]> {
  let found: Map<string, Found>;
  try {
    found = parseRead(await run(readScript(agents)));
  } catch {
    // The output may hold the files' text, so the reason is not passed on.
    throw new Error("could not read the agent logins on the sandbox");
  }
  const plan: { agent: LoginShape; login: StoredLogin | null; step: Step }[] = [];
  for (const agent of agents) {
    const login = await store.read(agent.login.provider);
    plan.push({ agent, login, step: decide(agent, login?.plain ?? null, found.get(agent.name) ?? { file: null, placed: null }) });
  }
  // A refresh is stored first, compare-and-swap on the login it replaced: when the stored login changed in the meantime, the sandbox's file
  // is not marked as placed, so the next sync places the stored one.
  const steps: { agent: LoginShape; step: Step }[] = [];
  for (const { agent, login, step } of plan) {
    if (step.kind !== "store" || login === null) {
      steps.push({ agent, step });
      continue;
    }
    const stored = await store.replace(agent.login.provider, login.expected, step.text);
    steps.push({ agent, step: stored ? step : ({ kind: "none" } as Step) });
  }
  const script = writeScript(steps);
  const out = script === "" ? "" : await run(script);
  const done = new Set(out.split("\n").map((l) => l.trim().split(" ")).filter((w) => w[0] === DONE_MARK && w[2] !== "moved" && w[2] !== "failed").map((w) => w[1]));
  const synced = steps.map(({ agent, step }) => ({ agent: agent.name, step: step.kind, done: step.kind === "none" || done.has(agent.name) }));
  // A step that did not finish is not an error the caller sees (the callers ignore the result), so it is logged here: the agent's name and
  // the step only, never the login or the file.
  for (const s of synced) if (!s.done) console.error(`ADE agent login ${s.agent} not synced: its ${s.step} step did not finish on the sandbox`);
  return synced;
}

/**
 * Syncs one machine's agent logins, for a caller that runs beside its work (a pairing, a session, a turn, a new login). It never throws: the
 * work it runs beside goes on, and the next sync tries again. The log names the machine only, and the error's message, which holds no login.
 */
export async function keepLogins(store: AdeLoginStore, machineName: string, run: (command: string) => Promise<string>, agents: readonly LoginShape[]): Promise<void> {
  try {
    await syncLogins(store, run, agents);
  } catch (err) {
    console.error(`machine ${machineName}: ADE agent logins not synced: ${err instanceof Error ? err.message : String(err)}`);
  }
}
