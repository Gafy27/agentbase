// The two programs a sandbox runs for GitHub, and the token file they read (docs/tokens-on-demand.md). The launch writes the token into the
// cache with the other files; the helpers only read it. Nothing reaches the gateway, and nothing is refreshed: the token is the person's own.
// Node and sh only: the base image has both.

export const HELPER_DIR = "/tmp/agentbase/bin";
export const GIT_HELPER = `${HELPER_DIR}/git-credential-agentbase`;
/** gh's wrapper sits in /usr/local/bin, which every shell has on PATH, login or not (a profile.d script does not reach `ssh host cmd`). */
export const GH_WRAPPER = "/usr/local/bin/gh";
/** git's system config: the helper by absolute path, so git finds it whatever PATH the shell has (the system files, placed as root). */
export const GIT_SYSTEM_CONFIG = "/etc/gitconfig";
/** The token file: one owner-only file, written by the launch with the helpers. */
export const CACHE_DIR = "/tmp/agentbase/cache";
export const CACHE_FILE = `${CACHE_DIR}/github-token.json`;

/** git's credential helper. `get` answers git with the token; `token` prints it for gh; `store` and `erase` keep nothing. */
export const GIT_HELPER_SOURCE = `#!/usr/bin/env node
// git-credential-agentbase: git's credential helper for github.com, reading the session's token file (docs/tokens-on-demand.md).
const CACHE_FILE = process.env.AGENTBASE_GITHUB_CACHE || ${JSON.stringify(CACHE_FILE)};
const op = process.argv[2];
const fail = (message, status = 1) => { process.stderr.write(\`git-credential-agentbase: \${message}\\n\`); process.exit(status); };

const fs = require("node:fs");
const readToken = () => {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")).token; } catch { return null; }
};

if (op === "store" || op === "erase") {
  // Nothing is kept: the token is the launch's, and git never writes a credential anywhere.
} else if (op === "token") {
  const token = readToken();
  if (!token) fail("no GitHub token is set for this session");
  process.stdout.write(token);
} else if (op === "get") {
  const input = fs.readFileSync(0, "utf8");
  const fields = Object.fromEntries(input.split("\\n").filter(Boolean).map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  // AGENTBASE_GIT_HOST names the host it serves: github.com unless a test points it at a stand-in.
  if (fields.host !== (process.env.AGENTBASE_GIT_HOST || "github.com") || !fields.path) process.exit(0);
  const token = readToken();
  if (!token) fail("no GitHub token is set for this session");
  process.stdout.write(\`username=x-access-token\\npassword=\${token}\\n\`);
} else {
  fail("usage: git-credential-agentbase get|store|erase|token", 2);
}
`;

/** git's system config. It names the helper only; the token stays in the token file. */
export const GIT_SYSTEM_CONFIG_SOURCE = `# GitHub for every shell (docs/tokens-on-demand.md): git's helper for github.com, by absolute path. No token is here.
[credential "https://github.com"]
	helper =
	helper = ${GIT_HELPER}
	useHttpPath = true
`;

/** gh cannot use a credential helper. The wrapper gives each gh run the token in its own environment, and nothing else holds it. */
export const GH_WRAPPER_SOURCE = `#!/bin/sh
# gh, for the direct GitHub path: each run gets the session's token for its own environment only (docs/tokens-on-demand.md).
dir=${HELPER_DIR}
real=
IFS=:
for d in $PATH; do
  [ "$d/gh" = "$0" ] && continue
  if [ -x "$d/gh" ]; then real="$d/gh"; break; fi
done
unset IFS
[ -n "$real" ] || { echo "gh: the GitHub CLI is not installed" >&2; exit 127; }
GH_TOKEN=$("$dir/git-credential-agentbase" token) || exit 1
export GH_TOKEN
exec "$real" "$@"
`;
