// The App's calls to GitHub, with GitHub answered by a fake fetch: agentbase's rulesets on a bound repository (docs/tokens-on-demand.md, "The rulesets").

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { agentbaseRulesets, defaultBranchRuleset, ensureRulesets, GitHubRefused, otherBranchesRuleset, RULESET_DEFAULT, RULESET_OTHERS, type AppConfig } from "./app.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });

interface Call { method: string; path: string; body?: unknown; auth?: string }

/** A GitHub that answers the App's calls: the token mint, the ruleset list, the ruleset writes, and the revocation. */
function fakeGitHub(options: { rulesets?: { id: number; name: string }[]; refuse?: { name: string; status: number; message: string } } = {}) {
  const calls: Call[] = [];
  const fetch = async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    calls.push({ method, path: u.pathname, body, auth });
    if (method === "POST" && u.pathname === "/app/installations/123/access_tokens") {
      return Response.json({ token: "ghs_admin", expires_at: new Date(Date.now() + 3_600_000).toISOString(), permissions: body.permissions, repositories: [{ full_name: "acme/web" }] }, { status: 201 });
    }
    if (method === "GET" && u.pathname === "/repos/acme/web/rulesets") return Response.json(options.rulesets ?? []);
    if (method === "DELETE" && u.pathname === "/installation/token") return new Response(null, { status: 204 });
    if (u.pathname === "/repos/acme/web/rulesets" || u.pathname.startsWith("/repos/acme/web/rulesets/")) {
      if (options.refuse && body?.name === options.refuse.name) return Response.json({ message: options.refuse.message }, { status: options.refuse.status });
      return Response.json({ id: 7 }, { status: method === "POST" ? 201 : 200 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  const app: AppConfig = { appId: "42", pem: privateKey, api: "https://api.github.test", fetch: fetch as typeof globalThis.fetch };
  return { app, calls };
}

test("the default-branch ruleset: no deletion, no non-fast-forward, every change through a pull request, and no bypass", () => {
  const ruleset = defaultBranchRuleset();
  assert.equal(ruleset.name, RULESET_DEFAULT);
  assert.equal(ruleset.enforcement, "active");
  assert.deepEqual(ruleset.conditions.ref_name.include, ["~DEFAULT_BRANCH"]);
  assert.deepEqual(ruleset.bypass_actors, []);
  assert.deepEqual(ruleset.rules.map((r) => r.type), ["deletion", "non_fast_forward", "pull_request"]);
});

test("the branch prefix: no branch outside agentbase/** can be updated, the default branch is left to its own ruleset, and no one bypasses it", () => {
  const ruleset = otherBranchesRuleset();
  assert.equal(ruleset.name, RULESET_OTHERS);
  assert.deepEqual(ruleset.conditions.ref_name.include, ["~ALL"]);
  assert.deepEqual(ruleset.conditions.ref_name.exclude, ["refs/heads/agentbase/**", "~DEFAULT_BRANCH"]);
  assert.deepEqual(ruleset.rules, [{ type: "update" }]);
  assert.deepEqual(ruleset.bypass_actors, []);
  assert.deepEqual(agentbaseRulesets().map((r) => r.name), [RULESET_DEFAULT, RULESET_OTHERS]);
});

test("binding a repo creates both rulesets, with a token that asks only for administration and metadata, and revokes that token", async () => {
  const gh = fakeGitHub();
  await ensureRulesets(gh.app, 123, "acme/web");
  const mint = gh.calls[0]!;
  assert.deepEqual(mint.body, { repositories: ["web"], permissions: { administration: "write", metadata: "read" } });
  const creates = gh.calls.filter((c) => c.method === "POST" && c.path === "/repos/acme/web/rulesets");
  assert.deepEqual(creates.map((c) => (c.body as { name: string }).name), [RULESET_DEFAULT, RULESET_OTHERS]);
  assert.ok(creates.every((c) => c.auth === "Bearer ghs_admin"));
  assert.deepEqual(creates[0]!.body, defaultBranchRuleset());
  assert.ok(gh.calls.some((c) => c.method === "DELETE" && c.auth === "Bearer ghs_admin"), "the admin token is revoked after use");
});

test("a bind that runs again updates the rulesets it made, and leaves other rulesets alone", async () => {
  const gh = fakeGitHub({ rulesets: [{ id: 99, name: "someone else's" }, { id: 7, name: RULESET_DEFAULT }, { id: 8, name: RULESET_OTHERS }] });
  await ensureRulesets(gh.app, 123, "acme/web");
  assert.ok(gh.calls.some((c) => c.method === "PUT" && c.path === "/repos/acme/web/rulesets/7"));
  assert.ok(gh.calls.some((c) => c.method === "PUT" && c.path === "/repos/acme/web/rulesets/8"));
  assert.equal(gh.calls.some((c) => c.method === "POST" && c.path === "/repos/acme/web/rulesets"), false);
  assert.equal(gh.calls.some((c) => c.path === "/repos/acme/web/rulesets/99"), false);
});

test("when GitHub refuses a ruleset, the bind fails with GitHub's reason and names the ruleset", async () => {
  const gh = fakeGitHub({ refuse: { name: RULESET_OTHERS, status: 403, message: "Upgrade to GitHub Pro or make this repository public" } });
  await assert.rejects(ensureRulesets(gh.app, 123, "acme/web"), (err: unknown) => {
    assert.ok(err instanceof GitHubRefused);
    assert.match((err as Error).message, /"agentbase: other branches are read-only" ruleset on acme\/web \(403\): Upgrade to GitHub Pro/);
    return true;
  });
});
