# Hardcoding audit

This audit covers `main` at `d29c06f`, made before the project was open-sourced, and was rechecked against
`1681420` (which only adds the unified Grok CLI to the image and a T3 startup script in `src/ades/`; it introduces
no new hardcoding beyond the pinned version and the T3 provider entry, both of the kind kept in section 9). It lists every place where a value,
a list of providers or a special case was written into code that should not know it, what was done about it, and
what was deliberately kept.

"Main" locations refer to `main@d29c06f`. "Now" locations refer to the tree after this cleanup.

## Summary

| Category | Found | Fixed | Kept (documented) |
|---|---:|---:|---:|
| 1. Registries duplicated in clients | 5 | 5 | 0 |
| 2. Paths and environment | 3 | 3 | 0 |
| 3. Test hooks and workarounds in production code | 4 | 4 | 0 |
| 4. Provider-specific special cases in shared code | 4 | 4 | 0 |
| 5. Personal and internal references | 5 | 5 | 0 |
| 6. Dead code and experiments | 6 | 6 | 0 |
| 7. Stale or wrong user-facing messages | 5 | 5 | 0 |
| 8. Settings and defaults | 9 | 9 (in config) | 0 |
| 9. Second pass (kept items fixed) | 8 | 8 | 0 |
| 10. Facts about outside services | 5 | n/a | 5 (overridable where they are settings) |

## 1. Registries duplicated in clients

The server already had a registry for providers, agents and forges, but clients kept their own copies, so adding an
entry meant editing several places and the copies drifted.

| Main | What was hardcoded | Fix |
|---|---|---|
| `apps/desktop/src/constants.ts:5` | `SANDBOX_PROVIDERS`, the eight provider names | Removed. The desktop app reads `GET /sandbox-providers`. |
| `apps/desktop/src/constants.ts:11-14` | `AGENTS`: name, label, binary and login provider of each agent | Removed. New `GET /agents` (`src/api/routes.ts`), with `label` added to `AgentProvider` (`src/agents/agent.ts`). |
| `apps/desktop/src/constants.ts:19`, `views/Repositories.tsx:17` | `REPO_CONNECTORS` = github, gitlab, bitbucket | Removed. `GET /connectors` now returns `git: true` for forges from the git registry. |
| `apps/desktop/src/schemas.ts:5` | Zod enums built from those lists | Relaxed to strings checked by the server. |
| `src/cli/main.ts:80` and the usage text | Provider list `e2b|daytona|…|vercel` written out | The help is generated from the command table; providers come from `SandboxProviderName` plus `device`. |

## 2. Paths and environment

| Main | What was hardcoded | Fix |
|---|---|---|
| `src/config.ts:64` | Data directory `~/.agentbase`, no override | `AGENTBASE_HOME`, else `~/.agentbase` (now `src/config.ts:66`). |
| `apps/desktop/src-tauri/src/config.rs:12` | `DATA_DIR = ".agentbase"` | Reads `AGENTBASE_HOME` the same way; test added. |
| `package.json:45` | `"install.sh"` in `files`, a file that does not exist | `files` is now `dist`, `image`, README, LICENSE, NOTICE. |

## 3. Test hooks and workarounds in production code

| Main | What was hardcoded | Fix |
|---|---|---|
| `src/connectors/git/sandbox.ts:55-57` | `AGENTBASE_GIT_HOST` env var that remapped forge hosts, read by the shipped credential helper only so tests could point it at a stand-in | Removed. The test adds the stand-in host to the cache entry instead (`src/connectors/github/direct.test.ts`). |
| `src/agents/claude-code/stream.test.ts:13` | Read a fixture from `spike/captures/`, a gitignored folder, so the test failed on every fresh clone | Fixture inlined in the test. |
| `src/connectors/github/direct.test.ts` (run helper) | Child process stdin with no error handler; a fast exit gave a flaky `EPIPE` | Handler added. |
| `src/agents/claude-code/index.ts:52,117` | `presetScript`: a base64-encoded Node script injected to pre-seed Claude's settings for the local runner | Removed with the local runner. |

## 4. Provider-specific special cases in shared code

| Main | What was hardcoded | Fix |
|---|---|---|
| `src/connectors/github/hooks.ts:22-30` | GitHub's hook assembled the git credential files itself | Removed. Every forge goes through the shared git assembly at launch (`src/connectors/git/sandbox.ts`, `src/session/launch.ts`). |
| `src/connectors/gitlab/hooks.ts:21-29` | Same for GitLab, a second copy | Removed, as above. Bitbucket, which had no copy, now gets the same treatment. |
| `src/connectors/github/sandbox-files.ts` (27 lines) | GitHub-only sandbox file writer | Deleted. |
| `src/sandbox/index.ts:34`, `e2b/index.ts:15`, `instabox/index.ts:14` | `PairableName` and `local:`: two providers special-cased for the local runner | Removed with the local runner; `SandboxProvider` has no `local`. |

A launch now also refuses to continue if a git connection's token was not opened, instead of silently starting
without credentials.

## 5. Personal and internal references

| Main | What | Fix |
|---|---|---|
| `docs/install.html:27`, `docs/device-sandboxes.md:10,18` | A personal domain and a `curl … | sh` install script that does not exist | Files removed. Install is documented from source ([getting-started.md](getting-started.md)). |
| `phases/` (116 files), `docs/prompts/` (5 files) | Internal planning documents and prompts for coding agents | Removed. |
| `docs/no-proxy-plan.md`, `acp-integration.md`, `tokens-on-demand.md`, `guide.md` | Internal design notes, partly out of date | Removed; what is still true is in the new docs. |
| ~330 lines across `src/` | Phase and decision ids (`P21.4`, `D5`, `Q6`, …) in comments and test names | Stripped; references to removed docs point to the new docs. |
| `src/credentials/vault.ts:1-3`, 15 comments in `src/sandbox/` | "Postgres", "the worker", "owner decision": a multi-process design that no longer exists | Rewritten to describe the single-process server and SQLite. |

## 6. Dead code and experiments

| Main | What | Fix |
|---|---|---|
| `src/local/` (16 files) | A standalone local runner with its own config, tunnel and relay, unused by the server or CLI | Deleted. `lock.ts` moved to `apps/ade/`, which uses it. |
| `src/sandbox/e2b/local*.ts`, `src/sandbox/instabox/local.ts` | Local-runner provider variants | Deleted. |
| `src/agents/custody.ts`, `src/agents/proxy.ts` (+ tests) | A model-proxy experiment, not wired | Deleted, with `AgentProvider.proxy`/`local` and their interfaces. |
| `scripts/copy-assets.mjs:20-21` | Copied the relay into `dist/` | Removed. |
| `src/credentials/credentials.ts:16-50` | `CredentialRef`, `Payer`, `payerFor`, `SecretStore`, `loadCredential`: a secret-store port with no adapter and no caller | Deleted; only `ModelProvider` and `scrub` remain. |
| `package.json:9` | `"init"` npm script duplicating `agentbase init` | Removed. |

## 7. Stale or wrong user-facing messages

| Main | Message | Fix |
|---|---|---|
| `src/cli/api.ts:25`, `apps/desktop/src/api/client.ts:26` | 401 said "run agentbase init again", but `init` refuses to run twice | Now names the real cause: a different `AGENTBASE_HOME` or a server to restart. |
| `src/cli/api.ts` (fetch) | Server not running printed `fetch failed` | "cannot reach the agentbase server at …: start it with agentbase serve". |
| `src/agents/claude-code/login.ts:44` | "run login claude-code again"; the command is `login claude` | Fixed. |
| `src/cli/main.ts` (`acp` help) | `--cwd` was accepted but not listed | Listed. |
| `image/Dockerfile:1-3`, `src/sandbox/release-check.ts:4-6` | Said E2B and Daytona images must be published by hand; the drivers build them | Comments corrected. |

## 8. Settings and defaults

These were already, or are now, in the config schema (`src/config.ts`) with documented defaults; see
[configuration.md](configuration.md). A test (`src/config.test.ts`) checks that
[`config.example.json`](../config.example.json) lists every default.

| Now | Value | Where it is set |
|---|---|---|
| `src/config.ts:66-71` | Data dir, `127.0.0.1`, port 3000 | `dataDir`, `host`, `port` |
| `src/config.ts` (`composio`, `connectors`) | Composio API and tool map, Bitbucket API | `composio.*`, `connectors.*` |
| `src/config.ts` (`composio`) | Tool sync: sweep interval, backoff, MCP config file mode | `composio.syncSweepSeconds`, `composio.syncBackoffSeconds`, `composio.syncBackoffMaxSeconds`, `composio.homeFileMode` |
| `src/agents/claude-code/index.ts`, `src/agents/codex/index.ts` | Each agent's default-home MCP file, the key or table it keeps servers under, and the entry shape | `homeMcp` on each agent (AgentProvider) |
| `src/config.ts:88-127` | Provider endpoints, templates, regions, Vercel session length | `instabox`, `freestyle`, `agent37`, `boxd`, `boat`, `vercel` |
| `src/config.ts:132` | T3 install paths, port, release URL | `ades.t3` |
| `src/config.ts:139-176` | Every timeout and backoff | `timeouts` |
| `src/config.ts` (`limits`) | Agent37 retry-after | `limits.retryAfterSeconds` |
| `src/config.ts:179` | Default agent | `defaultAgent` |
| `src/sandbox/record.ts:27` | Default idle timeout, 10 minutes | Per machine: `--timeout-minutes` |

## 9. Fixed in the second pass (before the merge to main)

| Was | Now |
|---|---|
| T3 unit `t3-instabox` and probe dir `/usr/local/lib/instabox/activity.d` as config defaults | `ades.t3.unit` defaults to `agentbase-t3`; `ades.t3.probeDir` defaults to the provider's own activity directory (InstaBox: `instabox.activityProbeDir`), else `/usr/local/lib/agentbase/activity.d`. The T3 definition lists the old names (`legacy`); an install stops and removes the old unit and probe before starting the new one, and a running old unit counts as running, so a busy ADE is not moved (`src/ades/core.ts`, `serviceSettings`). |
| Provider sizes and agent model lists only in code | Still each provider's and agent's own definition, now overridable: `sandbox.sizes`, `sandbox.defaultSizes`, `agents.<name>.models`. The registries apply them (`src/runtime.ts`); records are checked against the configured limits. |
| Dockerfile CLI versions editable only in the file | ARG defaults stay in `image/Dockerfile` (one place); `image.args` overrides them for every provider (`renderDockerfile`); an unknown ARG is refused at start. |
| Forge hosts `github.com`, `bitbucket.org` | GitHub and Bitbucket take a `base_url` like GitLab (GitHub Enterprise Server, Bitbucket Data Center, plus a Bitbucket `username`); `gh` gets `GH_HOST`/`GH_ENTERPRISE_TOKEN`; Data Center's REST API is `<base>/rest/api/latest`. Old connections keep the public defaults. |
| Connector env `roles` / `needed` | Removed with `envShape`, `envRules`, `processEnv`. |
| Scattered tunables (idle 10 min, login 365 days, device retry, machine sync, reattach, Boat command cap) | `sandbox.idleMinutes`, `limits.loginDays`, `timeouts.deviceRetrySeconds`, `timeouts.machineSyncSeconds`, `timeouts.reattachMinSeconds` / `reattachMaxSeconds` / `reattachWindowSeconds`, `boat.maxCommandSeconds`. |
| Desktop logo map | Built from `apps/desktop/src/assets/logos/*` by file name. |
| Hardcoding guard test marked `todo` | `src/config.test.ts` fails on a URL, a service hostname, a registry name outside its folder or registry, or a tunable constant outside `config.ts`. Its allowlist is four lines, each with a reason (a migration fact, AES-GCM lengths, a unit conversion). |

## 10. True facts about outside services (kept)

| Where | Value | Why |
|---|---|---|
| `src/sandbox/*/index.ts`, `src/agents/*/index.ts` | Each provider's sizes and timeout ranges; each agent's models | Facts of the provider's API and the pinned CLI, in their own folders; overridable in config. |
| `src/connectors/git/*.ts` | `https://github.com`, `https://gitlab.com`, `https://bitbucket.org` | Public defaults; a connection's `base_url` replaces them. |
| `image/Dockerfile` | ARG defaults and the xAI installer URL | Pinned because headless flags change; overridable with `image.args`. |
| `apps/ade/ades.ts` | herdr and Amp installer URLs | The vendors' own installers. |
| `src/config.ts` (`Protocol`) | JSON-RPC codes, HTTP statuses, 1 MiB patch cap | Protocol constants and safety limits. |

## Left

- Devices are registered but not wired to sessions ([devices.md](devices.md)).
- The guard test covers `src/`; `apps/` was checked by hand.
- The CI workflow (`.github/workflows/ci.yml`) is not in the repo: pushing it needs a token with the `workflow` scope.
