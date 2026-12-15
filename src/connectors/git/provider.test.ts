// Unit tests for the git provider registry: host matching, HTTPS credentials, proxy auth, and sandbox injection for both providers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { bitbucketGitProvider } from "./bitbucket.ts";
import { githubGitProvider } from "./github.ts";
import { gitlabGitProvider, gitlabApiBearerAuth } from "./gitlab.ts";
import { gitProvider, gitProviderForHost, gitProviders, isGitProvider, proxyAuthFor } from "./registry.ts";
import { bitbucketHooks } from "../bitbucket/hooks.ts";
import { CACHE_DIR, GIT_HELPER, GIT_HELPER_SOURCE, assembleGitSandbox, sandboxEnv, sandboxFiles } from "./sandbox.ts";

test("all forge providers are registered and look up by id", () => {
  assert.deepEqual(gitProviders.map((p) => p.id), ["github", "gitlab", "bitbucket"]);
  assert.equal(gitProvider("github"), githubGitProvider);
  assert.equal(gitProvider("gitlab"), gitlabGitProvider);
  assert.equal(gitProvider("bitbucket"), bitbucketGitProvider);
  assert.equal(isGitProvider("github"), true);
  assert.equal(isGitProvider("bitbucket"), true);
  assert.equal(isGitProvider("firecrawl"), false);
});

test("host matching: github.com, gitlab.com, bitbucket.org, and a self-managed GitLab base URL", () => {
  assert.deepEqual(githubGitProvider.hosts(), ["github.com"]);
  assert.deepEqual(gitlabGitProvider.hosts(), ["gitlab.com"]);
  assert.deepEqual(bitbucketGitProvider.hosts(), ["bitbucket.org"]);
  assert.deepEqual(
    gitlabGitProvider.hosts({ provider: "gitlab", base_url: "https://git.example.com/gitlab" }),
    ["git.example.com"],
  );
  assert.equal(gitProviderForHost("github.com")?.id, "github");
  assert.equal(gitProviderForHost("gitlab.com")?.id, "gitlab");
  assert.equal(gitProviderForHost("bitbucket.org")?.id, "bitbucket");
  assert.equal(
    gitProviderForHost("git.example.com", { gitlab: { provider: "gitlab", base_url: "https://git.example.com" } })?.id,
    "gitlab",
  );
  assert.equal(gitProviderForHost("example.com"), undefined);
});

test("HTTPS credential shapes: GitHub x-access-token, GitLab oauth2, Bitbucket x-token-auth", () => {
  assert.deepEqual(githubGitProvider.httpsCredential("tok"), { username: "x-access-token", password: "tok" });
  assert.deepEqual(gitlabGitProvider.httpsCredential("tok"), { username: "oauth2", password: "tok" });
  assert.deepEqual(bitbucketGitProvider.httpsCredential("tok"), { username: "x-token-auth", password: "tok" });
});

test("proxy auth: GitHub basic/bearer, GitLab oauth2 / PRIVATE-TOKEN, Bitbucket x-token-auth / bearer", () => {
  assert.deepEqual(proxyAuthFor("github", "git"), { basic: "x-access-token" });
  assert.equal(proxyAuthFor("github", "api"), "bearer");
  assert.deepEqual(proxyAuthFor("gitlab", "git"), { basic: "oauth2" });
  assert.deepEqual(proxyAuthFor("gitlab", "api"), { header: "PRIVATE-TOKEN" });
  assert.deepEqual(proxyAuthFor("bitbucket", "git"), { basic: "x-token-auth" });
  assert.equal(proxyAuthFor("bitbucket", "api"), "bearer");
  assert.equal(gitlabApiBearerAuth(), "bearer");
  assert.throws(() => proxyAuthFor("nope", "git"), /no git provider/);
});

test("GitLab store seals the token and records provider + base_url; default host is gitlab.com", () => {
  const def = gitlabGitProvider.store!({ key: "glpat-secret-token-value" });
  assert.equal(def.account, "gitlab.com");
  assert.equal(def.plain, "glpat-secret-token-value");
  assert.deepEqual(def.details, { provider: "gitlab", base_url: "https://gitlab.com" });
  const custom = gitlabGitProvider.store!({ key: "glpat-x", base_url: "https://gitlab.acme.test" });
  assert.equal(custom.account, "gitlab.acme.test");
  assert.deepEqual(custom.details, { provider: "gitlab", base_url: "https://gitlab.acme.test" });
});

test("sandbox injection: one helper, per-provider cache files, no token in env or system config", () => {
  const assembled = assembleGitSandbox([
    { provider: githubGitProvider, token: "ghp_aaa" },
    { provider: gitlabGitProvider, token: "glpat_bbb", details: { provider: "gitlab", base_url: "https://gitlab.com" } },
  ]);
  assert.equal(assembled.env.GIT_TERMINAL_PROMPT, "0");
  assert.ok(!Object.values(assembled.env).some((v) => v.includes("ghp_aaa") || v.includes("glpat_bbb")));
  assert.ok(assembled.env.GIT_CONFIG_KEY_1?.includes("github.com"));
  assert.ok([...Object.values(assembled.env)].some((v) => String(v).includes("gitlab.com")));
  // URL helpers are cleared before ours, so a provider image helper (boxd) does not stay first.
  assert.equal(assembled.env.GIT_CONFIG_VALUE_1, "");
  assert.equal(assembled.env.GIT_CONFIG_VALUE_2, GIT_HELPER);

  const helper = assembled.files.find((f) => f.path === GIT_HELPER)!;
  assert.equal(helper.mode, "755");
  const ghCache = assembled.files.find((f) => f.path === `${CACHE_DIR}/github.json`)!;
  const glCache = assembled.files.find((f) => f.path === `${CACHE_DIR}/gitlab.json`)!;
  assert.equal(ghCache.mode, "600");
  assert.deepEqual(JSON.parse(ghCache.content), {
    id: "github", hosts: ["github.com"], username: "x-access-token", token: "ghp_aaa",
  });
  assert.deepEqual(JSON.parse(glCache.content), {
    id: "gitlab", hosts: ["gitlab.com"], username: "oauth2", token: "glpat_bbb",
  });
  // gh sits in the helper dir (session PATH) and optionally under /usr/local/bin when root placement works.
  assert.deepEqual(assembled.path, ["/tmp/agentbase/bin"]);
  assert.ok(assembled.files.some((f) => f.path === "/tmp/agentbase/bin/gh"));
  assert.ok(!assembled.systemFiles.some((f) => f.content.includes("ghp_aaa") || f.content.includes("glpat_bbb")));
  assert.ok(assembled.systemFiles.some((f) => f.path === "/usr/local/bin/gh"));
});

test("the helper answers git per host and username, and ignores unknown hosts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agb-git-"));
  const cache = join(dir, "cache");
  mkdirSync(cache);
  const helper = join(dir, "git-credential-agentbase");
  writeFileSync(helper, GIT_HELPER_SOURCE, { mode: 0o755 });
  chmodSync(helper, 0o755);
  writeFileSync(join(cache, "github.json"), JSON.stringify(githubGitProvider.cacheEntry("gh-tok")));
  writeFileSync(join(cache, "gitlab.json"), JSON.stringify(gitlabGitProvider.cacheEntry("gl-tok")));

  const run = (args: string[], input = "") => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(helper, args, { env: { ...process.env, AGENTBASE_GIT_CACHE_DIR: cache }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d: Buffer) => { out += d; });
    child.stderr.on("data", (d: Buffer) => { err += d; });
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(input);
  });

  const gh = await run(["get"], "protocol=https\nhost=github.com\npath=acme/web.git\n\n");
  assert.equal(gh.code, 0, gh.err);
  assert.equal(gh.out, "username=x-access-token\npassword=gh-tok\n");

  const gl = await run(["get"], "protocol=https\nhost=gitlab.com\npath=acme/web.git\n\n");
  assert.equal(gl.code, 0, gl.err);
  assert.equal(gl.out, "username=oauth2\npassword=gl-tok\n");

  const other = await run(["get"], "protocol=https\nhost=example.com\npath=acme/web.git\n\n");
  assert.equal(other.out, "");

  const tok = await run(["token", "gitlab"]);
  assert.equal(tok.out, "gl-tok");
});

test("sandboxEnv and sandboxFiles alone match assemble for a single provider", () => {
  const binding = { provider: githubGitProvider, token: "t" };
  assert.deepEqual(sandboxEnv([binding]), assembleGitSandbox([binding]).env);
  assert.deepEqual(sandboxFiles([binding]).files.map((f) => f.path), assembleGitSandbox([binding]).files.map((f) => f.path));
});

test("GitHub Enterprise Server: a base URL moves git's host and points gh at it; github.com keeps the old account", () => {
  const ghe = githubGitProvider.store!({ key: "tok", base_url: "https://ghe.example.test/" });
  assert.deepEqual(ghe, { account: "ghe.example.test", plain: "tok", details: { provider: "github", base_url: "https://ghe.example.test" } });
  assert.deepEqual(githubGitProvider.hosts(ghe.details), ["ghe.example.test"]);
  assert.equal(gitProviderForHost("ghe.example.test", { github: ghe.details })?.id, "github");
  const wrapper = githubGitProvider.cli!.wrapperSource(GIT_HELPER, githubGitProvider.hosts(ghe.details));
  assert.match(wrapper, /GH_HOST=ghe\.example\.test/);
  assert.match(wrapper, /export GH_HOST GH_ENTERPRISE_TOKEN/);
  const dotcom = githubGitProvider.cli!.wrapperSource(GIT_HELPER, githubGitProvider.hosts());
  assert.ok(!dotcom.includes("GH_HOST"), "github.com needs no GH_HOST");
  assert.deepEqual(githubGitProvider.store!({ key: "tok", base_url: "" }).account, "", "a connection to github.com keeps the account it had");
  assert.deepEqual(githubGitProvider.hosts({}), ["github.com"], "a connection stored before base URLs uses github.com");
});

test("Bitbucket Data Center: a base URL and username go into git's cache entry; Cloud keeps x-token-auth", () => {
  const dc = bitbucketGitProvider.store!({ key: "tok", base_url: "https://bitbucket.corp.test", username: "gabriel" });
  assert.equal(dc.account, "bitbucket.corp.test");
  assert.deepEqual(bitbucketGitProvider.cacheEntry("tok", dc.details), { id: "bitbucket", hosts: ["bitbucket.corp.test"], username: "gabriel", token: "tok" });
  assert.deepEqual(bitbucketGitProvider.cacheEntry("tok"), { id: "bitbucket", hosts: ["bitbucket.org"], username: "x-token-auth", token: "tok" });
  assert.equal(bitbucketGitProvider.store!({ key: "tok" }).account, "");
  assert.throws(() => githubGitProvider.store!({ key: "tok", username: "x" }), "GitHub takes no username");
});

test("the Bitbucket sandbox hook gives a Data Center connection its own REST API", () => {
  const hooks = bitbucketHooks({ AGENTBASE_BITBUCKET_API: "https://api.bitbucket.org/2.0" });
  const given = (details: unknown) => ({ address: "", placeholder: "", scope: {}, session: "s", key: "k", connection: { id: "c", account: "", sealed: null, details, access: "read" } }) as never;
  assert.equal(hooks.sandbox!(given(null)).BITBUCKET_API_URL, "https://api.bitbucket.org/2.0");
  assert.equal(hooks.sandbox!(given({ provider: "bitbucket", base_url: "https://bitbucket.corp.test" })).BITBUCKET_API_URL, "https://bitbucket.corp.test/rest/api/latest");
});
