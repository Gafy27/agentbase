// The two programs a sandbox runs for GitHub (docs/tokens-on-demand.md). Git and gh talk to GitHub directly; these programs ask the gateway
// for a token at the moment one is needed, and keep nothing. They are written into the sandbox by the launch, under one directory.
// Node and sh only: the base image has both.

export const HELPER_DIR = "/tmp/agentbase/bin";
export const GIT_HELPER = `${HELPER_DIR}/git-credential-agentbase`;
export const GH_WRAPPER = `${HELPER_DIR}/gh`;
/** The gateway's path that mints a token. Must equal the connector definition's `internal` path. */
export const TOKEN_PATH = "/agentbase/github/token";

/** git's credential helper. `get` mints a token for the repository git is talking to; `store` and `erase` do nothing, so nothing is kept. */
export const GIT_HELPER_SOURCE = `#!/usr/bin/env node
// git-credential-agentbase: git's credential helper for github.com. It asks the gateway for an installation token narrowed to the
// repository, and prints it. It never writes a credential anywhere: store and erase are no-ops.
const op = process.argv[2];
const fail = (message, status = 1) => { process.stderr.write(\`git-credential-agentbase: \${message}\\n\`); process.exit(status); };

async function mint(repositories) {
  const gateway = process.env.AGENTBASE_GITHUB_GATEWAY, placeholder = process.env.AGENTBASE_GITHUB_PLACEHOLDER, session = process.env.AGENTBASE_GITHUB_SESSION;
  if (!gateway || !placeholder || !session) fail("GitHub is not connected to this session");
  const body = repositories ? { session, repositories } : { session };
  let res;
  try {
    res = await fetch(new URL(${JSON.stringify(TOKEN_PATH)}, gateway), {
      method: "POST", headers: { authorization: \`Bearer \${placeholder}\`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
  } catch {
    fail("agentbase could not be reached, so GitHub access is refused");
  }
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) fail(\`GitHub access was refused (\${res.status}): \${answer.message ?? "no reason given"}\`);
  return answer.token;
}

const main = async () => {
  if (op === "store" || op === "erase") return;
  if (op === "token") {
    // gh asks for every repository this session is bound to, so one token serves its one run.
    process.stdout.write(\`\${await mint(undefined)}\\n\`);
  } else if (op === "get") {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const fields = Object.fromEntries(input.split("\\n").filter(Boolean).map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    // AGENTBASE_GIT_HOST names the host it serves: github.com unless a test points it at a stand-in.
    if (fields.host !== (process.env.AGENTBASE_GIT_HOST || "github.com") || !fields.path) return;
    const repository = fields.path.replace(/\\.git$/, "").replace(/\\/$/, "");
    if (!/^[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+$/.test(repository)) fail(\`not a repository path: \${fields.path}\`);
    const token = await mint([repository]);
    process.stdout.write(\`username=x-access-token\\npassword=\${token}\\n\`);
  } else {
    fail("usage: git-credential-agentbase get|store|erase|token", 2);
  }
};
main();
`;

/** gh cannot use a credential helper, so this wrapper mints a token for one run and passes it in GH_TOKEN. Nothing is kept. */
export const GH_WRAPPER_SOURCE = `#!/bin/sh
# gh, for the direct GitHub path: a token is minted for this one run and set in GH_TOKEN for it only.
dir=${HELPER_DIR}
real=
IFS=:
for d in $PATH; do
  [ "$d" = "$dir" ] && continue
  if [ -x "$d/gh" ]; then real="$d/gh"; break; fi
done
unset IFS
[ -n "$real" ] || { echo "gh: the GitHub CLI is not installed" >&2; exit 127; }
token=$("$dir/git-credential-agentbase" token </dev/null) || exit 1
GH_TOKEN=$token exec "$real" "$@"
`;
