// What a GitHub write may do (the connection's access is write). A git push may only update branches under the agent prefix, so
// main and other branches are refused. REST and GraphQL writes are limited to opening and updating pull requests and commenting,
// so a merge, a ref update or a commit made through the API cannot reach main. The push protocol is in ../git/protocol.ts.

export { COMMAND_LIMIT, pushAllowed, pushCommands, rejectionReport, type PushCommand } from "../git/protocol.ts";

/** The largest GraphQL body the proxy reads whole in order to check it. */
export const GRAPHQL_LIMIT = 256 * 1024;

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
