// What a GitHub write may do (the connection's access is write). A git push may only update branches under the agent prefix, so
// main and other branches are refused. REST and GraphQL writes are limited to opening and updating pull requests and commenting,
// so a merge, a ref update or a commit made through the API cannot reach main. Pure functions, so the rules are tested here alone.

export interface PushCommand { old: string; new: string; ref: string }

/** The largest command list a push may carry before its flush. A real one is a few hundred bytes per branch. */
export const COMMAND_LIMIT = 64 * 1024;
/** The largest GraphQL body the proxy reads whole in order to check it. */
export const GRAPHQL_LIMIT = 256 * 1024;

/**
 * Reads the command list at the start of a git-receive-pack request: pkt-lines up to a flush. "incomplete" means more bytes
 * are needed; "invalid" means the bytes are not a command list (a compressed body, a signed push, a stray line).
 */
export function pushCommands(buf: Buffer): { commands: PushCommand[]; caps: string } | "incomplete" | "invalid" {
  const commands: PushCommand[] = [];
  let caps = "";
  let at = 0;
  for (;;) {
    if (buf.length - at < 4) return "incomplete";
    const hex = buf.toString("latin1", at, at + 4);
    if (!/^[0-9a-f]{4}$/i.test(hex)) return "invalid";
    const len = parseInt(hex, 16);
    if (len === 0) break; // flush: the commands are over
    if (len < 4) return "invalid";
    if (buf.length - at < len) return "incomplete";
    let line = buf.toString("utf8", at + 4, at + len).replace(/\n$/, "");
    at += len;
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      caps = line.slice(nul + 1); // capabilities ride after the first command
      line = line.slice(0, nul);
    }
    if (line.startsWith("shallow ")) continue;
    const match = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (\S+)$/i.exec(line);
    if (!match) return "invalid";
    commands.push({ old: match[1]!, new: match[2]!, ref: match[3]! });
  }
  return commands.length > 0 ? { commands, caps } : "invalid";
}

/** One git pkt-line of `payload` (a Buffer): four hex digits of length, counting themselves, then the bytes. */
const pktLine = (payload: Buffer) => Buffer.concat([Buffer.from((payload.length + 4).toString(16).padStart(4, "0")), payload]);

/**
 * The answer git reads for a push the gateway refuses (report-status): each command is rejected with the reason, so git prints it
 * ("! [remote rejected] ... (reason)"). A plain HTTP error would show git only "RPC failed; HTTP 403". With side-band-64k the report
 * travels in band 1, as git expects when that capability was asked for.
 */
export function rejectionReport(commands: PushCommand[], caps: string, message: string): Buffer {
  const lines = [pktLine(Buffer.from("unpack ok\n")), ...commands.map((c) => pktLine(Buffer.from(`ng ${c.ref} ${message}\n`)))];
  const report = Buffer.concat([...lines, Buffer.from("0000")]);
  if (!/\bside-band(-64k)?\b/.test(caps)) return report;
  const size = caps.includes("side-band-64k") ? 65515 : 995;
  const parts: Buffer[] = [];
  for (let at = 0; at < report.length; at += size) parts.push(pktLine(Buffer.concat([Buffer.from([1]), report.subarray(at, at + size)])));
  return Buffer.concat([...parts, Buffer.from("0000")]);
}

/** Every command must update a branch under the agent prefix. Tags, main and any other branch are refused. */
export function pushAllowed(commands: PushCommand[], prefix: string): boolean {
  return commands.length > 0 && commands.every((c) => c.ref.startsWith(`refs/heads/${prefix}`) && c.ref.length > `refs/heads/${prefix}`.length && !c.ref.includes(".."));
}

/** REST writes an agent may make: open a pull request, update one, and comment on one. Anything else that writes is refused. */
const REST_WRITES: [method: string, path: RegExp][] = [
  ["POST", /^\/repos\/[^/]+\/[^/]+\/pulls$/],
  ["PATCH", /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/],
  ["POST", /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/],
];

/** `path` is the REST path without its query. Reads (GET and HEAD) are always allowed by the router, so only writes are checked here. */
export function restWriteAllowed(method: string, path: string): boolean {
  return REST_WRITES.some(([m, re]) => m === method && re.test(path));
}

/** The GraphQL mutations an agent may run: opening and updating a pull request, and commenting. */
const GRAPHQL_WRITES = new Set(["createPullRequest", "updatePullRequest", "addComment"]);

/**
 * Reads a GraphQL request body (JSON with a `query`) and says whether it may run. A query with no mutation is a read. A mutation
 * must be one operation whose root fields are all in GRAPHQL_WRITES. Anything unclear is refused.
 */
export function graphqlAllowed(text: string): boolean {
  let query: unknown;
  try { query = (JSON.parse(text) as { query?: unknown }).query; } catch { return false; }
  if (typeof query !== "string") return false;
  const at = query.search(/\bmutation\b/);
  if (at < 0) return true;
  if (/\bmutation\b/.test(query.slice(at + "mutation".length))) return false;
  const open = query.indexOf("{", at);
  if (open < 0) return false;
  const fields = rootFields(query.slice(open));
  return fields.length > 0 && fields.every((f) => GRAPHQL_WRITES.has(f));
}

/** The identifiers at the top level of an operation's selection set: its root fields, with aliases skipped. */
function rootFields(body: string): string[] {
  const fields: string[] = [];
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '"') { // skip a string, escapes included, so a brace inside it does not move the depth
      for (i++; i < body.length && body[i] !== '"'; i++) if (body[i] === "\\") i++;
      continue;
    }
    if (ch === "{" || ch === "(") depth++;
    else if (ch === "}" || ch === ")") depth--;
    else if (depth === 1 && /[A-Za-z_]/.test(ch)) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(body.slice(i))![0];
      i += word.length - 1;
      const after = /^\s*(.)/.exec(body.slice(i + 1))?.[1];
      if (after !== ":") fields.push(word); // "alias: field" names the field, which is the next word
    }
  }
  return fields;
}
