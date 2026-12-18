import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { appJwt, GitHubAppError, GitHubInstallation, githubAppFromEnv, installationAccount, installationIdFor, installationToken, type GitHubApp } from "./app.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const PUBLIC = publicKey.export({ type: "spki", format: "pem" }).toString();
const API = "https://api.github.com";

/** A fake GitHub: the requests it gets, and the answer it gives. */
function fakeGitHub(answer: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return answer(String(input), init ?? {});
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const app = (fetch: typeof globalThis.fetch): GitHubApp => ({
  appId: "12345",
  privateKey: PEM,
  apiBase: API,
  apiVersion: "2022-11-28",
  timeoutMs: 30_000,
  permissions: { contents: "write", metadata: "read", pull_requests: "write" },
  fetch,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("the App's JWT is RS256, names the App, and is valid for ten minutes less the clock skew", () => {
  const now = 1_900_000_000;
  const jwt = appJwt("12345", PEM, now);
  const [header, payload, signature] = jwt.split(".") as [string, string, string];
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url").toString()), { iat: now - 60, exp: now + 540, iss: "12345" });
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(PUBLIC, Buffer.from(signature, "base64url")), "signed by the App's key");
});

test("an installation token is asked for the selected repositories by name, with the App's permissions, and is returned", async () => {
  const github = fakeGitHub(() => json({ token: "ghs_installation", expires_at: "2030-01-01T01:00:00Z" }, 201));
  const made = await installationToken(app(github.fetch), GitHubInstallation.parse({ installation_id: 99, repositories: ["acme/web", "acme/api"] }));
  assert.deepEqual(made, { token: "ghs_installation", expiresAt: "2030-01-01T01:00:00Z" });
  const [call] = github.calls;
  assert.equal(call!.url, `${API}/app/installations/99/access_tokens`);
  assert.equal(call!.init.method, "POST");
  assert.deepEqual(JSON.parse(String(call!.init.body)), { repositories: ["web", "api"], permissions: { contents: "write", metadata: "read", pull_requests: "write" } });
  const headers = call!.init.headers as Record<string, string>;
  assert.match(headers.authorization!, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/, "the call is made with the App's JWT");
  assert.equal(headers["x-github-api-version"], "2022-11-28");
});

test("a refused token request throws GitHub's message, and neither the App's key nor the token is in it", async () => {
  const github = fakeGitHub(() => json({ message: "Not Found" }, 404));
  await assert.rejects(
    installationToken(app(github.fetch), GitHubInstallation.parse({ installation_id: 7, repositories: ["acme/web"] })),
    (err: unknown) => err instanceof GitHubAppError && /\(404\): Not Found/.test(String(err)) && !String(err).includes("BEGIN"),
  );
});

test("an installation's account is read by its login, and a repository must be named as owner/name", async () => {
  const github = fakeGitHub(() => json({ account: { login: "acme" } }));
  assert.equal(await installationAccount(app(github.fetch), 99), "acme");
  assert.equal(github.calls[0]!.url, `${API}/app/installations/99`);
  assert.throws(() => GitHubInstallation.parse({ installation_id: 1, repositories: ["web"] }));
});

test("an installation token with no repositories named covers every repository the App is installed on", async () => {
  const github = fakeGitHub(() => json({ token: "ghs_all", expires_at: "2027-01-01T01:00:00Z" }, 201));
  await installationToken(app(github.fetch), GitHubInstallation.parse({ installation_id: 5 }));
  assert.deepEqual(JSON.parse(String(github.calls[0]!.init.body)), { permissions: { contents: "write", metadata: "read", pull_requests: "write" } });
});

test("the installation for an account is found by its login, whatever its case, and refused when the App is not installed there", async () => {
  const github = fakeGitHub(() => json([{ id: 11, account: { login: "Acme" } }, { id: 12, account: { login: "other" } }]));
  assert.equal(await installationIdFor(app(github.fetch), "acme"), 11);
  assert.match(github.calls[0]!.url, /\/app\/installations\?per_page=100$/);
  await assert.rejects(installationIdFor(app(fakeGitHub(() => json([])).fetch), "ghost"), GitHubAppError);
});

test("the App is read from the env, with its key's line breaks written as \\n, and absent when either part is unset", () => {
  const settings = { callSeconds: 30, appPermissions: { contents: "write" } };
  const made = githubAppFromEnv({ AGENTBASE_GITHUB_APP_ID: "77", AGENTBASE_GITHUB_APP_PRIVATE_KEY: "line1\\nline2" }, settings);
  assert.equal(made?.appId, "77");
  assert.equal(made?.privateKey, "line1\nline2");
  assert.equal(made?.timeoutMs, 30_000);
  assert.equal(githubAppFromEnv({ AGENTBASE_GITHUB_APP_ID: "77" }, settings), null);
  assert.equal(githubAppFromEnv({ AGENTBASE_GITHUB_APP_PRIVATE_KEY: "x" }, settings), null);
});
