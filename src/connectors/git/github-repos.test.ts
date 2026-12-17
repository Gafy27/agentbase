// The GitHub repository list behind `--pick`: fields mapped, pages followed through the Link header, a refusal surfaced, and a
// self-managed instance answered under /api/v3. The forge is stubbed, so no network is used.

import { test } from "node:test";
import assert from "node:assert/strict";
import { githubGitProvider, nextPage } from "./github.ts";

/** Replaces fetch for one test with the given replies, in order, and records each URL it was asked for. */
function stubFetch(t: { after(fn: () => void): void }, replies: Array<{ status?: number; body: unknown; link?: string }>) {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    asked.push(String(url));
    const reply = replies.shift();
    assert.ok(reply, `unexpected request to ${String(url)}`);
    const headers = reply.link ? { link: reply.link } : undefined;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  return asked;
}

const repo = (name: string, extra: Record<string, unknown> = {}) => ({
  full_name: `you/${name}`, clone_url: `https://github.com/you/${name}.git`, default_branch: "main", private: false, html_url: "x", ...extra,
});

test("the next page comes from the Link header, and none when there is no next", () => {
  assert.equal(nextPage('<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=9>; rel="last"'), "https://api.github.com/user/repos?page=2");
  assert.equal(nextPage('<https://api.github.com/user/repos?page=1>; rel="prev"'), null);
  assert.equal(nextPage(null), null);
});

test("lists the repos of github.com with their clone URL, default branch and visibility, and follows the next page", async (t) => {
  const asked = stubFetch(t, [
    { body: [repo("app", { private: true })], link: '<https://api.github.com/user/repos?per_page=100&sort=updated&page=2>; rel="next"' },
    { body: [repo("site")] },
  ]);
  const repos = await githubGitProvider.listRepos!("ghp_test");
  assert.deepEqual(repos, [
    { full_name: "you/app", clone_url: "https://github.com/you/app.git", default_branch: "main", private: true },
    { full_name: "you/site", clone_url: "https://github.com/you/site.git", default_branch: "main", private: false },
  ]);
  assert.equal(asked.length, 2);
  assert.match(asked[0], /^https:\/\/api\.github\.com\/user\/repos\?per_page=100&sort=updated$/);
});

test("the token goes in the authorization header, never in the URL", async (t) => {
  const real = globalThis.fetch;
  let seen: RequestInit | undefined;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    seen = init;
    return new Response("[]", { status: 200 });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  await githubGitProvider.listRepos!("ghp_secret");
  assert.equal((seen?.headers as Record<string, string>).authorization, "Bearer ghp_secret");
});

test("a refused token surfaces the forge's status, not the token", async (t) => {
  stubFetch(t, [{ status: 401, body: { message: "Bad credentials" } }]);
  await assert.rejects(githubGitProvider.listRepos!("ghp_bad"), /GitHub refused the repository list \(HTTP 401\)/);
});

test("a self-managed instance answers under /api/v3 of its own base URL", async (t) => {
  const asked = stubFetch(t, [{ body: [] }]);
  await githubGitProvider.listRepos!("ghp_test", { provider: "github", base_url: "https://ghe.example.com" });
  assert.equal(asked[0], "https://ghe.example.com/api/v3/user/repos?per_page=100&sort=updated");
});
