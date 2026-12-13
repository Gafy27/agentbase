// The two programs a sandbox runs for GitHub (docs/tokens-on-demand.md). Git and gh talk to GitHub directly. At session start the launch
// runs `seed`, which mints one session-wide token, caches it with its expiry, and logs gh in with it. Git's helper answers from the cache
// until REFRESH_MS before the token dies, and only then asks the gateway again. So a valid cached token works with the gateway down.
// They are written into the sandbox by the launch, under one directory, on every launch (never baked into an image).
// Node and sh only: the base image has both.

export const HELPER_DIR = "/tmp/agentbase/bin";
export const GIT_HELPER = `${HELPER_DIR}/git-credential-agentbase`;
export const GH_WRAPPER = `${HELPER_DIR}/gh`;
/** The token cache: one owner-only file, rewritten by every seed. The launch removes it before seeding, so an image never keeps one. */
export const CACHE_DIR = "/tmp/agentbase/cache";
export const CACHE_FILE = `${CACHE_DIR}/github-token.json`;
/** The gateway's path that mints a token. Must equal the connector definition's `internal` path. */
export const TOKEN_PATH = "/agentbase/github/token";
/** A cached token is used only while more than this is left; inside it, the helper asks the gateway for a new one. */
export const REFRESH_MS = 10 * 60_000;

/** git's credential helper, and the session's seed. `get` answers git; `seed` runs once at session start; `ensure` is run by the gh wrapper. */
export const GIT_HELPER_SOURCE = `#!/usr/bin/env node
// git-credential-agentbase: git's credential helper for github.com, and the session's token cache (docs/tokens-on-demand.md).
// The cache holds one session-wide token and its expiry, in a file only this user can read. The helper answers from it while more than
// ${REFRESH_MS / 60_000} minutes are left, and asks the gateway for a new one only inside that window.
const CACHE_FILE = process.env.AGENTBASE_GITHUB_CACHE || ${JSON.stringify(CACHE_FILE)};
const REFRESH_MS = ${REFRESH_MS};
const op = process.argv[2];
const fail = (message, status = 1) => { process.stderr.write(\`git-credential-agentbase: \${message}\\n\`); process.exit(status); };

async function mint(repositories) {
  const gateway = process.env.AGENTBASE_GITHUB_GATEWAY, placeholder = process.env.AGENTBASE_GITHUB_PLACEHOLDER, session = process.env.AGENTBASE_GITHUB_SESSION;
  if (!gateway || !placeholder || !session) throw new Error("GitHub is not connected to this session");
  const body = repositories ? { session, repositories } : { session };
  let res;
  try {
    res = await fetch(new URL(${JSON.stringify(TOKEN_PATH)}, gateway), {
      method: "POST", headers: { authorization: \`Bearer \${placeholder}\`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error("agentbase could not be reached, so GitHub access is refused");
  }
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(\`GitHub access was refused (\${res.status}): \${answer.message ?? "no reason given"}\`);
  return answer;
}

const readCache = async () => {
  const fs = await import("node:fs");
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); } catch { return null; }
};
const fresh = (cache) => cache !== null && Date.parse(cache.expires_at) - Date.now() > REFRESH_MS;

/** Mints the session-wide token and caches it. The file is written under a temporary name and renamed, so a reader never sees half of it. */
async function refresh() {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const answer = await mint(undefined);
  // The gateway's answer names the repositories as owner/name strings (hooks.ts, issue).
  const cache = { token: answer.token, expires_at: answer.expires_at, repositories: answer.repositories };
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true, mode: 0o700 });
  const tmp = \`\${CACHE_FILE}.\${process.pid}.tmp\`;
  fs.writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
  fs.renameSync(tmp, CACHE_FILE);
  await loginGh(answer.token);
  return cache;
}

/** gh keeps its own login, so it is given the token on stdin: no GH_TOKEN, nothing on a command line. Skipped when gh is not installed. */
async function loginGh(token) {
  const cp = await import("node:child_process");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const dirs = (process.env.PATH || "").split(":").filter((d) => d && d !== ${JSON.stringify(HELPER_DIR)});
  const real = dirs.map((d) => path.join(d, "gh")).find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } });
  if (!real) return;
  const run = cp.spawnSync(real, ["auth", "login", "--with-token"], { input: token, stdio: ["pipe", "ignore", "pipe"] });
  if (run.status !== 0) process.stderr.write(\`git-credential-agentbase: gh did not take the token: \${String(run.stderr).trim()}\\n\`);
}

const readStdinFields = async () => {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return Object.fromEntries(input.split("\\n").filter(Boolean).map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
};

const main = async () => {
  if (op === "store" || op === "erase") return;
  if (op === "seed") {
    // The launch removes the old cache first. If the seed fails, there is no cache: git and gh then mint on demand, and fail closed if the gateway is down.
    const fs = await import("node:fs");
    try { fs.rmSync(CACHE_FILE, { force: true }); } catch {}
    try { await refresh(); } catch (err) { process.stderr.write(\`git-credential-agentbase: no token seeded: \${err.message}\\n\`); }
    return;
  }
  if (op === "ensure") {
    // The gh wrapper runs this before each gh run: it refreshes the cache, and gh's login, only inside the window.
    if (!fresh(await readCache())) {
      try { await refresh(); } catch (err) { fail(err.message); }
    }
    return;
  }
  if (op === "get") {
    const fields = await readStdinFields();
    // AGENTBASE_GIT_HOST names the host it serves: github.com unless a test points it at a stand-in.
    if (fields.host !== (process.env.AGENTBASE_GIT_HOST || "github.com") || !fields.path) return;
    const repository = fields.path.replace(/\\.git$/, "").replace(/\\/$/, "");
    if (!/^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/.test(repository)) fail(\`not a repository path: \${fields.path}\`);
    let cache = await readCache();
    if (!fresh(cache)) {
      try { cache = await refresh(); } catch { cache = null; }
    }
    let token;
    if (fresh(cache) && cache.repositories.includes(repository)) {
      token = cache.token;
    } else {
      // No usable cache covers this repository, and the refresh was refused: ask for this repository alone, or fail closed.
      try { token = (await mint([repository])).token; } catch (err) { fail(err.message); }
    }
    process.stdout.write(\`username=x-access-token\\npassword=\${token}\\n\`);
  } else {
    fail("usage: git-credential-agentbase get|store|erase|seed|ensure", 2);
  }
};
main();
`;

/** gh cannot use a credential helper. The wrapper refreshes the cache (and gh's login) when the token is near expiry, then runs the real gh. It sets no GH_TOKEN. */
export const GH_WRAPPER_SOURCE = `#!/bin/sh
# gh, for the direct GitHub path: the cached token is refreshed first when it is near expiry; gh's own login holds the token.
dir=${HELPER_DIR}
real=
IFS=:
for d in $PATH; do
  [ "$d" = "$dir" ] && continue
  if [ -x "$d/gh" ]; then real="$d/gh"; break; fi
done
unset IFS
[ -n "$real" ] || { echo "gh: the GitHub CLI is not installed" >&2; exit 127; }
"$dir/git-credential-agentbase" ensure </dev/null || exit 1
exec "$real" "$@"
`;
