# Task: make `claude --machine` use the per-session HOME code, and stop defaulting new machines to InstaBox

Repo: /home/gaby/bitbucket/agentbase. Do not commit. Leave the changes in the working tree and list the files you changed.

## Background

Two problems were found while testing the per-session HOME change on an E2B sandbox (`e2b-dev2`).

**Problem 1: the change is not on the path the user runs.**

- The per-session HOME, the seeding of `.claude`, `homeSeeded`, the nullable `branch`, and the `--session` flag all live in `packages/claude/src/` (`run.ts`, `session.ts`, `lock.ts`, `cli.ts`, `config.ts`).
- Nothing under `src/` imports `packages/claude`. The API (`src/api/server.ts`, started by `npm start` from `src/serve/main.ts`) does not run it.
- The `agentbase` CLI (`src/cli/bin.ts`, `src/cli/claude-shell.ts`, command `claude`) talks to the API and attaches to sessions created by `src/session/` (`launch.ts`, `terminal.ts`, `interactive.ts`). That is a separate implementation with no per-session HOME, no seed, and no `--session`.
- `packages/claude/src/cli.ts` has no npm script and no README entry. It runs only as `node packages/claude/src/cli.ts claude --machine <name>`.
- Result: restarting the API and running `agentbase claude <machine>` does not test the change.

**Problem 2: a new machine defaults to InstaBox.**

- `packages/claude/src/config.ts` has `AGENTBASE_PROVIDER: z.enum(PROVIDERS).default('instabox')`.
- `packages/claude/src/run.ts`, in `claudeRun`: `const kind = known?.provider ?? cfg.AGENTBASE_PROVIDER;`. So `--machine e2b-dev2` with no env var tries InstaBox and fails on the free plan, unless the operator sets `AGENTBASE_PROVIDER=e2b`.
- Check whether `src/cli/` or `src/session/` has the same default. If so, fix it there too.

## What to do

### 1. Put the change on the path users run

Pick one and say which in the report:

- (a) Make the `agentbase claude` path in `src/cli` and `src/session` use the per-session HOME behavior. That means the session API must create the session's HOME, seed `.claude`, set `HOME` and `$HOME/work` in the terminal command, and continue the conversation when `$HOME/.claude/projects` is non-empty. Reuse `packages/claude/src/` logic by importing it, or move the shared parts into `src/` and have `packages/claude` import from there. Do not duplicate the command builder.
- (b) If `src/session` is meant to replace `packages/claude`, say so in the report and stop. Do not guess.

Either way, add a script to `package.json`, for example `"claude-local": "node --env-file-if-exists=.env packages/claude/src/cli.ts"`, only if (a) is not chosen. Document in the report which command the user should run to test.

Constraints:
- Do not change the proxy, the relay, or the credential handling.
- Keep the setup lock on the machine. It stops two runs from creating two sandboxes for one machine.
- Use zod for any new config or record shape.

### 2. New machines default to the paired provider, not InstaBox

Change how `kind` is chosen for a machine that has no record yet:

1. An explicit provider for a new machine: add `--provider <instabox|e2b>` to the `claude` command, and use it when the machine is new. If the machine exists, the stored provider wins. If `--provider` disagrees with the stored provider, refuse with a clear error.
2. If `--provider` is not given: if exactly one provider is paired in the store, use it. If none or several are paired, refuse with a message that names the options. Do not default to InstaBox.
3. Remove `default('instabox')` from `AGENTBASE_PROVIDER`, or make the default undefined, so the choice is explicit. Update any test that relied on the default.

Make the same change in `src/cli` and `src/session` if they have the default.

## Tests

- Run `node --test "packages/claude/src/**/*.test.ts"` from the repo root. Baseline before this task: 55 pass, 0 fail.
- Add tests:
  - a new machine with one paired provider uses it;
  - a new machine with two paired providers and no `--provider` is refused;
  - `--provider` disagreeing with a stored machine is refused;
  - if the CLI path changed, a test that the `src/cli` claude command builds the same terminal command as `packages/claude`.
- Run `npx tsc -p tsconfig.json --noEmit` and confirm exit 0.

## Real check (do this, and report what each shows)

1. Restart the API: `npm start` from the repo root. It must listen on 127.0.0.1:3000 and 3001.
2. Run the path you wired up for machine `e2b-dev2` with no provider env var. Expect it to choose `e2b` because it is the only paired provider. Expect a line `session <id> on e2b-dev2`, and in the run log `session home seeded` and `terminal started`.
3. Check the sandbox pauses after the run ends.
4. Run the same command a second time with `--session <id>`. Expect the same `HOME` and `CONTINUE=--continue` in the command.

Creating an E2B sandbox costs money and is not undone by deleting local files. Before the first real run, ask the user to confirm. A run that was already started may still be live; check for it and let it end before starting another.

## Report back

- Which option you took for problem 1, and why.
- Files changed, with one line each.
- Test results: baseline and after.
- Output of the real check, step by step.
- Anything you could not verify.
- Every choice not decided above, marked as one the user can redirect. For example: the name of the new script, whether `--provider` is required when two providers are paired, and whether `src/session` should import from `packages/claude` or the other way round.
