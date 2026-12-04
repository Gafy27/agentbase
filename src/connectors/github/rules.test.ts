import { test } from "node:test";
import assert from "node:assert/strict";
import { graphqlAllowed, pushAllowed, pushCommands, rejectionReport, restWriteAllowed } from "./rules.ts";

/** One git pkt-line: four hex digits of length (counting themselves), then the payload. */
const pkt = (text: string) => `${(text.length + 4).toString(16).padStart(4, "0")}${text}`;
const ZERO = "0".repeat(40), NEW = "a".repeat(40);
const command = (ref: string, extra = "") => pkt(`${ZERO} ${NEW} ${ref}${extra}`);

test("pushCommands reads the commands up to the flush, skipping shallow lines and capabilities (user rules: branch-only pushes)", () => {
  const buf = Buffer.from(pkt(`shallow ${"b".repeat(40)}`) + command("refs/heads/agentbase/x", "\0report-status") + command("refs/heads/agentbase/y") + "0000PACK");
  const parsed = pushCommands(buf);
  assert.notEqual(parsed, "incomplete");
  assert.notEqual(parsed, "invalid");
  assert.deepEqual((parsed as { commands: unknown[] }).commands, [
    { old: ZERO, new: NEW, ref: "refs/heads/agentbase/x" },
    { old: ZERO, new: NEW, ref: "refs/heads/agentbase/y" },
  ]);
});

test("pushCommands asks for more bytes while a line or the flush is still arriving, and refuses what is not a command list", () => {
  const whole = command("refs/heads/agentbase/x") + "0000";
  assert.equal(pushCommands(Buffer.from(whole.slice(0, 10))), "incomplete");
  assert.equal(pushCommands(Buffer.from(whole.slice(0, whole.length - 2))), "incomplete");
  assert.equal(pushCommands(Buffer.from("\x1f\x8b\x08\x00gzip-bytes")), "invalid", "a compressed body cannot be checked, so it is refused");
  assert.equal(pushCommands(Buffer.from("0000")), "invalid", "a push with no commands is refused");
  assert.equal(pushCommands(Buffer.from(pkt("push-cert\0") + "0000")), "invalid", "a signed push is refused");
});

test("pushAllowed: only refs/heads under the agent prefix pass; main, tags, and a traversal are refused (user rules)", () => {
  const cmd = (ref: string) => [{ old: ZERO, new: NEW, ref }];
  assert.equal(pushAllowed(cmd("refs/heads/agentbase/fix-login"), "agentbase/"), true);
  assert.equal(pushAllowed(cmd("refs/heads/main"), "agentbase/"), false);
  assert.equal(pushAllowed(cmd("refs/heads/agentbase/"), "agentbase/"), false, "the bare prefix is not a branch");
  assert.equal(pushAllowed(cmd("refs/tags/agentbase/v1"), "agentbase/"), false);
  assert.equal(pushAllowed(cmd("refs/heads/agentbase/../main"), "agentbase/"), false);
  assert.equal(pushAllowed([...cmd("refs/heads/agentbase/a"), ...cmd("refs/heads/main")], "agentbase/"), false, "one bad command refuses the push");
  assert.equal(pushAllowed([], "agentbase/"), false);
});

test("restWriteAllowed: pull requests and comments only; merges, ref updates and contents writes are refused (user rules)", () => {
  assert.equal(restWriteAllowed("POST", "/repos/acme/web/pulls"), true);
  assert.equal(restWriteAllowed("PATCH", "/repos/acme/web/pulls/12"), true);
  assert.equal(restWriteAllowed("POST", "/repos/acme/web/issues/12/comments"), true);
  assert.equal(restWriteAllowed("PUT", "/repos/acme/web/pulls/12/merge"), false);
  assert.equal(restWriteAllowed("PATCH", "/repos/acme/web/git/refs/heads/main"), false);
  assert.equal(restWriteAllowed("POST", "/repos/acme/web/git/refs"), false);
  assert.equal(restWriteAllowed("PUT", "/repos/acme/web/contents/README.md"), false);
  assert.equal(restWriteAllowed("DELETE", "/repos/acme/web/pulls/12"), false);
});

test("graphqlAllowed: reads pass; the pull request and comment mutations pass; any other mutation, or an unclear one, is refused (user rules)", () => {
  const body = (query: string) => JSON.stringify({ query });
  assert.equal(graphqlAllowed(body("query { viewer { login } }")), true);
  assert.equal(graphqlAllowed(body('mutation { createPullRequest(input: {repositoryId: "r", title: "t", baseRefName: "main", headRefName: "agentbase/x"}) { pullRequest { number } } }')), true);
  assert.equal(graphqlAllowed(body('mutation { addComment(input: {subjectId: "s", body: "hi"}) { clientMutationId } }')), true);
  assert.equal(graphqlAllowed(body('mutation { mergePullRequest(input: {pullRequestId: "p"}) { clientMutationId } }')), false);
  assert.equal(graphqlAllowed(body('mutation { createRef(input: {name: "refs/heads/main"}) { clientMutationId } }')), false);
  assert.equal(graphqlAllowed(body('mutation { addComment(input: {subjectId: "s", body: "x"}) { clientMutationId } mergePullRequest(input: {pullRequestId: "p"}) { clientMutationId } }')), false, "one bad root field refuses the whole operation");
  assert.equal(graphqlAllowed(body('mutation { ok: mergePullRequest(input: {pullRequestId: "p"}) { clientMutationId } }')), false, "an alias does not hide the field");
  assert.equal(graphqlAllowed(body('mutation { addComment(input: {body: "}mergePullRequest{"}) { clientMutationId } }')), true, "braces inside a string do not change the fields");
  assert.equal(graphqlAllowed(body('mutation { addComment(input: {body: "x"}) { clientMutationId } } mutation { mergePullRequest(input: {pullRequestId: "p"}) { clientMutationId } }')), false, "two mutation operations are refused");
  assert.equal(graphqlAllowed("not json"), false);
  assert.equal(graphqlAllowed(JSON.stringify({ variables: {} })), false, "a body with no query is refused");
});

test("rejectionReport answers a refused push in git's report-status: unpack ok, then ng per ref with the reason (user rules: git shows why)", () => {
  const cmds = [{ old: ZERO, new: NEW, ref: "refs/heads/main" }, { old: ZERO, new: NEW, ref: "refs/tags/v1" }];
  const reason = "pushes are allowed only to branches under agentbase/";
  assert.equal(
    rejectionReport(cmds, "report-status", reason).toString(),
    pkt("unpack ok\n") + pkt(`ng refs/heads/main ${reason}\n`) + pkt(`ng refs/tags/v1 ${reason}\n`) + "0000",
  );
  const banded = rejectionReport(cmds, "report-status side-band-64k", reason);
  assert.equal(banded.subarray(4, 5)[0], 1, "with side-band-64k the report travels in band 1");
  assert.equal(banded.subarray(banded.length - 4).toString(), "0000", "and the band ends with a flush");
});

test("pushCommands returns the capabilities the client asked for, so the report can match them", () => {
  const parsed = pushCommands(Buffer.from(command("refs/heads/main", "\0report-status side-band-64k agent=git/2") + "0000PACK"));
  assert.notEqual(parsed, "incomplete");
  assert.notEqual(parsed, "invalid");
  assert.equal((parsed as { caps: string }).caps, "report-status side-band-64k agent=git/2");
});
