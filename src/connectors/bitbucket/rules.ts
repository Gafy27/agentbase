// What a Bitbucket write may do. A git push goes through the shared push rules (../git/protocol.ts): only branches under the agent
// prefix. REST writes are limited to opening, updating and commenting on pull requests, so a merge, a branch or a tag made through the
// API cannot reach main. Pure functions, so the rules are tested here alone.

/** REST writes an agent may make: open a pull request, update one, and comment on one. Anything else that writes is refused. */
const REST_WRITES: [method: string, path: RegExp][] = [
  ["POST", /^\/2\.0\/repositories\/[^/]+\/[^/]+\/pullrequests$/],
  ["PUT", /^\/2\.0\/repositories\/[^/]+\/[^/]+\/pullrequests\/\d+$/],
  ["POST", /^\/2\.0\/repositories\/[^/]+\/[^/]+\/pullrequests\/\d+\/comments$/],
];

/** `path` is the REST path without its query. Reads (GET and HEAD) are always allowed by the router, so only writes are checked here. */
export function restWriteAllowed(method: string, path: string): boolean {
  return REST_WRITES.some(([m, re]) => m === method && re.test(path));
}
