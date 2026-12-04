import { test } from "node:test";
import assert from "node:assert/strict";
import { restWriteAllowed } from "./rules.ts";

test("Bitbucket REST writes: pull requests can be opened, updated and commented on; merges, branches and other writes are refused (user rules)", () => {
  assert.equal(restWriteAllowed("POST", "/2.0/repositories/acme/web/pullrequests"), true);
  assert.equal(restWriteAllowed("PUT", "/2.0/repositories/acme/web/pullrequests/12"), true);
  assert.equal(restWriteAllowed("POST", "/2.0/repositories/acme/web/pullrequests/12/comments"), true);
  assert.equal(restWriteAllowed("POST", "/2.0/repositories/acme/web/pullrequests/12/merge"), false, "a merge is refused");
  assert.equal(restWriteAllowed("POST", "/2.0/repositories/acme/web/refs/branches"), false, "a branch made through the API is refused");
  assert.equal(restWriteAllowed("DELETE", "/2.0/repositories/acme/web/pullrequests/12"), false);
  assert.equal(restWriteAllowed("PUT", "/2.0/repositories/acme/web/pullrequests/12/comments/3"), false);
});
