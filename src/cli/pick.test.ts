// The filter behind `--pick`: a query narrows the list by name, without case; an empty query keeps every repo.

import { test } from "node:test";
import assert from "node:assert/strict";
import { filterRepos, type GitRepoView } from "./pick.ts";

const repos: GitRepoView[] = [
  { full_name: "you/agentbase", clone_url: "https://github.com/you/agentbase.git", default_branch: "main", private: false },
  { full_name: "you/Site-Docs", clone_url: "https://github.com/you/Site-Docs.git", default_branch: "main", private: true },
  { full_name: "team/agent-tools", clone_url: "https://github.com/team/agent-tools.git", default_branch: "dev", private: true },
];

test("an empty or blank query keeps every repo", () => {
  assert.deepEqual(filterRepos(repos, ""), repos);
  assert.deepEqual(filterRepos(repos, "   "), repos);
});

test("a query matches part of the full name, without case", () => {
  assert.deepEqual(filterRepos(repos, "agent").map((r) => r.full_name), ["you/agentbase", "team/agent-tools"]);
  assert.deepEqual(filterRepos(repos, "SITE").map((r) => r.full_name), ["you/Site-Docs"]);
  assert.deepEqual(filterRepos(repos, "team/").map((r) => r.full_name), ["team/agent-tools"]);
});

test("a query that matches nothing returns nothing", () => {
  assert.deepEqual(filterRepos(repos, "nope"), []);
});
