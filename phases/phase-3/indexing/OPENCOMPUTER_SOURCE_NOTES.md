# OpenComputer source: harness start, credentials, isolation and the gateway

**Kind:** module
**Source:** https://github.com/diggerhq/opencomputer, Apache-2.0, read-only clone at `/workspace/opencomputer-readonly`, commit `5b536c946fb04359cd1bacbaef925b97f5dd7fe6` (2026-12-01 on the source). An earlier README-only note used `bc17907`.
**Concerns:** Phase 3 objective (how a harness is started, how credentials reach it, and what isolation and streaming look like in a working system); also Phase 1's OpenComputer sketch
**Verdict axis:** archaeology
**Status:** draft

Tags: [S] stated in the cited source file; [I] inference by this note.

**Question:** What does OpenComputer's actual source do when it starts Claude Code, Codex or OpenCode, streams events, injects credentials (including Claude or ChatGPT subscription logins), isolates a session, keeps state, idles or resumes, and uses Cloudflare Workers and Durable Objects?

## Answer in plain language

The public repository is two products that share a name. On a VM, the Calvin host starts one long-lived **Claude Code or Codex** process per session, each in a rootless Podman container, and talks to a Cloudflare gateway over an outbound WebSocket. It does **not** start those harnesses with the official one-shot headless flags (`claude -p` with stream-json, or `codex exec`). Claude Code is started through the Agent SDK `query()` call in streaming-input mode, with partial messages on, a resume session id when one exists, and a permission mode. Codex is started as `codex app-server`, a JSON-RPC process on standard input and output. The top-level README still says Calvin also starts OpenCode in Podman; that is not present under the Calvin runner. OpenCode lives in a separate Cloudflare Worker that hosts one OpenCode loop inside a session Durable Object. [S]

Credentials never enter the session as real values. The harness is given only a placeholder, in an environment variable or a custom Codex provider key. A small model proxy on the host, reached over a Unix socket mounted into the container, strips that placeholder and puts the real API key or subscription token on each upstream request. The public build routes every session onto the organization's managed models; the modules that would route a per-user subscription are named in comments and are replaced at build time, so they are not in this tree. What is in the tree is the CLI capture, the self-hosted encrypted store, the proxy, and the interface those overlay modules are expected to satisfy. [S]

Claude subscription login, in the CLI, is a fresh `claude setup-token` run on the user's machine (or a token piped in). The CLI looks for a token that starts with `sk-ant-oat01-`, sends it to the service with a one-time connect code, and does not write it locally. Codex / ChatGPT login is a fresh browser OAuth with PKCE against `auth.openai.com`, not a read of the user's existing `~/.codex/auth.json`. The CLI builds an auth.json-shaped payload (id, access and refresh tokens) and uploads it. Server-side refresh of a ChatGPT token is implemented as a refresh-token grant, 60 seconds before expiry, keeping the previous refresh token when the response does not return a new one. A Claude setup-token is treated as a stored secret, not refreshed in the code that was read. [S]

Session isolation on a Podman host is one container `sp-runner-<id>` and one home volume `sp-home-<id>` per runner id, started with `podman start --attach` in a systemd user unit of the runner user. The host never runs git on what a session wrote; helper containers do. Workspace state is git clones plus per-session worktrees on disk, not a general git-backed session store. The session's event journal is a JSONL file on the VM, mirrored to a SessionLog Durable Object (large event bodies later spill to R2). After a configurable idle time (default two hours without deliveries), the host tells the runner to exit; the container and home can stay, and the next message starts a new runner that resumes the same conversation from disk. [S]

## Why it matters for this project

agentbase already planned a one-time subscription login like boat.dev, with real credentials injected as environment variables or a Codex credential file inside the sandbox (P3.3). OpenComputer shows a stricter injection path that still matches "no login inside the sandbox": the sandbox never holds the real secret. That closes a gap the earlier design accepted as later work, and it removes the need to write a Codex `auth.json` into the sandbox and read it back, which is what created the refresh-race question (B-19, Q16). [I]

The CLI capture path is a second, inspectable source for the same idea as boat.dev: run `claude setup-token` on the user's machine, take the printed `sk-ant-oat01-` token, store it encrypted, spend it through the proxy. It does not tell us whether boat.dev has an agreement with Anthropic, and it does not change Anthropic's or OpenAI's terms (Q14, B-20, B-21, the remaining half of B-22). [I]

The harness start path is also a fact that agentbase's official-docs research did not have. If agentbase stays on `claude -p` and `codex exec`, OpenComputer's flags must not be copied as if they were those commands. If agentbase later prefers one long-lived process per session, OpenComputer shows that this can still survive idle, stop and resume: the process exits, the files remain, a new process resumes by session or thread id. That is evidence for P3.2 Q12, not an owner decision. [I]

## How it works

A person connects a Claude plan by running the OpenComputer CLI with a dashboard connect code. The CLI runs `claude setup-token` in the terminal (or `npx -y @anthropic-ai/claude-code setup-token`), reads the token from the TUI output or a hidden paste, and posts it. The token is not saved on that machine. A ChatGPT plan opens a browser to OpenAI's authorize URL with PKCE, receives tokens on `http://localhost:1455/auth/callback`, and posts an auth.json-shaped body. The CLI never reads Claude Code's own login files or `~/.codex/auth.json`. [S]

On a self-hosted gateway, a pasted Anthropic API key (`sk-ant-` but not `sk-ant-oat…`) or a setup-token (`sk-ant-oat…`) is sealed with the gateway's encryption key and stored on a stand-in Account Durable Object. The setup page states that sessions spend it through the host's model proxy and the runner never sees it. In the public managed-agents build, `createModelAccess` returns `noModelAccess()`, so every session uses the organization's managed models and nothing can be connected; comments say a deploy-repo overlay (six named modules, not in this tree) replaces that file when subscription routing is on. [S]

When a session runs, the host binds the container's model-proxy caller to a profile and the real credential. The runner sets `ANTHROPIC_UNIX_SOCKET` (and a placeholder in `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`) for Claude, or writes a Codex `config.toml` with a custom provider `calvin`, `CALVIN_MODEL_KEY` as the placeholder, `approval_policy = "never"`, `sandbox_mode = "danger-full-access"`, and no `auth.json`. Claude is started with Agent SDK `query({ prompt: inbox, options: { … resume, permissionMode, model, includePartialMessages: true } })`. SDK messages are translated into a shared harness event vocabulary. Codex is spawned as the configured binary plus `app-server`; Calvin then sends JSON-RPC `initialize`, `thread/resume` or `thread/start`, and turns. Codex notifications are translated the same way. [S]

Events are appended to a per-session JSONL journal on the VM (one writer, flock, gapless seq). The host mirrors unacked events to the gateway. If the WebSocket drops, the host dials again with jittered backoff (one second, doubling to 30 seconds, ping every 25 seconds). After a reconnect, the spool rewinds to the last ack so unacked events are sent again; the SessionLog Durable Object upserts by session and seq. Clients read that durable copy (and may get a 409 reset if their cursor is gone). [S]

If nothing is delivered for `SP_IDLE_MS` (default two hours), and the runner is not busy, has no open terminal and is not running subagents, the host sends an `exit` frame. A later start that finds a `stopped` runner lets it go and starts a new one from the current release, re-binding the model route and re-sending secrets. On Podman, a stopped container with a record is left for the next message, which resumes the same container with its home intact; a restarted host redials a running container that answers with the record's session key, or stops it and resumes on the next message if it does not. [S]

## Key findings and evidence

### Calvin does not use official one-shot headless flags

- One Claude Code process per session is an Agent SDK `query()` in streaming-input mode, fed from an Inbox that yields user messages as they arrive (`computer/src/runner/harness/claude/process.ts:1-3`, `computer/src/runner/harness/claude/inbox.ts:1-21`). [S]
- Start options include `includePartialMessages: true`, `allowDangerouslySkipPermissions: true`, `agentProgressSummaries: true`, `settingSources: ['project']`, `resume: h.sdkSessionId`, `permissionMode`, and an explicit `model` because, the comment says, without one the SDK takes the account's default, "which for a setup-token on the VM is Sonnet" (`computer/src/runner/harness/claude/process.ts:51-113`). [S]
- There is no `claude -p`, no `--output-format stream-json`, and no `codex exec` in these start paths. [S]
- If a stored Claude session id has no transcript in this home, resume is dropped and a new conversation starts; a failed lookup keeps the id (`computer/src/runner/harness/claude/resume.ts:1-26`). [S]
- SDK messages are the only input to the Claude translator, which maps them to a shared harness vocabulary (text, tools, errors, usage) (`computer/src/runner/harness/claude/translate.ts:1-16`, file length 259 lines). [S]

### Codex is `codex app-server` and JSON-RPC, not `codex exec`

- One `codex app-server` per session; Calvin's inputs become turns; a steer goes into the running turn; notifications become records (`computer/src/runner/harness/codex/harness.ts:1-6`, `180-230`). [S]
- The child is spawned with args `['app-server']`. After start, Calvin sends `initialize` (client name `calvin`, `experimentalApi: true`), then `thread/resume` with the stored thread id or `thread/start`. A resume that fails starts a new thread (`computer/src/runner/harness/codex/harness.ts:187-230`; `computer/src/runner/harness/codex/app-server.ts:1-5`). [S]
- Per session, `CODEX_HOME` is a 0700 directory named by a hash of the session key. `writeHome` always deletes `auth.json`. The environment is an allow-list; no `OPENAI_*` or `CODEX_*` except `CODEX_HOME`; the placeholder is `CALVIN_MODEL_KEY` and is excluded from commands Codex runs (`computer/src/runner/harness/codex/config.ts:1-118`). [S]
- `config.toml` sets `approval_policy = "never"`, `sandbox_mode = "danger-full-access"`, a custom provider whose `base_url` is Calvin's loopback, `wire_api = "responses"`, and `history.persistence = "none"` (`computer/src/runner/harness/codex/config.ts:70-94`). [S]

### OpenCode is not started by Calvin in this tree

- No OpenCode runner exists under `computer/src/runner/harness/`. [S]
- The repository README still says the Calvin gateway starts Claude Code, Codex or OpenCode in rootless Podman (`README.md:53-58`). That claim is not backed by the Calvin runner source at this commit. [S]
- A separate Worker "hosts one OpenCode model loop per session Durable Object" (`services/managed-agents/src/workerd-runtime/README.md:1-10`; class `OpenCodeSessionDurableObject` in `services/managed-agents/wrangler.workerd.jsonc`). [S]

### A model proxy holds the real credential

- The proxy sits between session model clients and upstream APIs. The client is configured with a placeholder; the proxy knows the session, puts the real credential on the request, and forwards it. "The credential is never in the session's environment, files or logs" (`computer/modelproxy/README.md:1-16`). [S]
- Shipped profiles include `anthropic-key` (`X-Api-Key`), `claude-oauth` (`Authorization: Bearer {token}`), `openrouter`, and `openai-key`. A request whose `Authorization` or `X-Api-Key` is not the placeholder is refused (`computer/modelproxy/README.md:20-42, 118-120`). [S]
- With `SP_LAUNCH=podman`, a session container mounts only the proxy's API socket, at the same path, and nothing else of the proxy (`computer/README.md` env table, `SP_MODEL_SOCKET`). [S]
- Claude Code is pointed at that socket: every credential variable is cleared, `ANTHROPIC_BASE_URL` is set, `ANTHROPIC_UNIX_SOCKET` is set, and only the profile's `tokenEnv` receives the placeholder. "No credential value is ever set here" (`computer/src/runner/harness/claude/model-env.ts:1-44`). [S]

### Subscription capture, storage, probe and refresh

- The CLI is explicit: the subscription credential "goes straight from this process to the connect endpoint; it is never printed or written here" (`cli/src/computer-connect.ts:10-15`). It accepts only `sk-ant-oat01-` plus a 20–400 character body (`cli/src/computer-connect.ts:100-107`). [S]
- `model connect` "Never reads ~/.codex/auth.json or Claude Code's own login: a separate login keeps the person's own CLIs signed in" (`cli/src/commands.ts:315-320`). For Claude it runs `claude setup-token` and tells the user the token "is not saved on this machine" (`cli/src/commands.ts:388-391`). For Codex it runs `codexLogin("codex_cli_rs")` and uploads `codexAuthJson` (`cli/src/commands.ts:332-347`; `cli/src/computer-connect.ts:78-97`). [S]
- The ChatGPT login is authorization-code plus PKCE against `https://auth.openai.com/oauth/authorize` and `/oauth/token`, with a hardcoded client id observed in this file, scope `openid profile email offline_access`, and a callback on `localhost:1455` (`cli/src/codex-oauth.ts:6-18, 48-75`). This is OpenComputer's observed client, not a documented public API for third parties to reuse. [S]
- Self-host setup classifies a pasted token as `oauth` if it starts with `sk-ant-oat`, else `api-key` if it matches `sk-ant-` (`services/managed-agents/src/selfhost/setup.ts:267-270`). The page text says the value is stored encrypted, never shown again, and spent through the host's model proxy (`services/managed-agents/src/selfhost/setup.ts:336`). Sealing uses `crypto/seal.ts` and `BLUE_CHANNEL_ENCRYPTION_KEY`; status never returns the value (`services/managed-agents/src/selfhost/account.ts:1-16, 63-67, 88-92`). [S]
- The ModelAccess interface documents probe, connect, and `ExpiredToken` values `wait`, `go`, or `defer` while a ChatGPT access token is being refreshed (`services/managed-agents/src/actors/computer/held-for-org/model-access/model-access.ts:1-16, 170-171, 275-331`). A format error tells the user a setup token "starts with sk-ant-oat01-" (`model-access.ts:221`). [S]
- In this public tree, `createModelAccess` returns `noModelAccess()`: "a build with subscription routing replaces this file." The comment names six overlay modules that are not present (`model-access-impl.ts:1-9`; `model-access.ts:1-16, 430-440`). How the hosted product probes a Claude token or stores per-user subscriptions is therefore not readable here. [S]
- What is readable is Codex refresh on the connections helper: if `expiresAt` is more than 60 seconds in the future, return the credential; otherwise POST `grant_type=refresh_token`; if the response omits `refresh_token`, keep the previous one (`services/managed-agents/src/connections/codex.ts:114-121, 166-183`). [S]

### Isolation, workspace state, journals (and the "git-backed store" claim)

- Rootless Podman is installed for the `agent` user; root never has a Podman store; every Podman call is that user's (`computer/deploy/vm/sandbox.sh:1-7, 32-34`). [S]
- Launch on Podman is a user unit that only runs `podman start --attach` of an already-created container `sp-runner-<id>` (`computer/src/host/launch.ts:1-12, 35-45`; `computer/src/host/sandbox/podman-args.ts:1-32, 82`). Inside and outside, the session user is `1500:1500`. The container mounts the proxy API socket, not the control socket. [S]
- The host never runs git and never opens a workspace file; helper containers do (`computer/src/host/sandbox/scripts.ts` header, cited in `computer/README.md` `SP_LAUNCH`). [S]
- Workspace layout: per person, clones under `ws/<repo>/` that sessions do not edit; per session, a fork with one git worktree per repository on branch `sp/<key>` (`computer/src/workspaces/index.ts:5-11`). Remotes are HTTPS with a credential helper, not tokens in the remote URL (`index.ts:18-20`). [S]
- The product README says session state "is written first to the VM's local disk, then persisted to a git-backed store" (`README.md:53`). No general git-backed journal or session-metadata store was found. What was found is: (1) those git worktrees for workspace files; (2) a JSONL journal on local disk at `journals/<cs_…>/<cs_…>.jsonl` (`computer/src/api/journal.ts:1-18`); (3) a durable copy of that log in the SessionLog Durable Object, with event bodies over 8 KiB of JSON spilled to R2 (`services/managed-agents/src/actors/session-log/durable-object.ts:1-24`). [S]

### Streaming, reconnect, idle, stop and resume

- The host-to-gateway link is one WebSocket, dialled again after every close with jittered backoff, pinged every 25 seconds because "proxies in front of the gateway drop idle connections at 30 s". Backoff starts at 1 second and caps at 30 seconds. `send` drops frames while the link is down; "deliveries are the gateway's to retry." `redial` drops immediately and dials within 200 ms after an identity change (`computer/src/host/gateway-link.ts:1-15, 48-52, 86-91, 121`). [S]
- The journal mirror "Never drops an event." After a reconnect, `rewind` moves the send pointer back to the last ack so unacked events go again, at least once, in seq order. The Durable Object upserts by (session, seq) (`computer/src/host/api-spool.ts:1-16`). [S]
- Default idle: `SP_IDLE_MS` is 2 hours. A runner that is not exiting, not busy, past that silence, and has no open terminal is sent `{ t: 'exit' }`. Subagents reset the idle timer (`computer/src/host/host-config.ts:25-26, 52`; `computer/src/host/main.ts:285-293`). [S]
- A start that finds a runner already `stopped` (idle exit or `!restart`) waits for it to go, then starts a new runner from the current release and re-sends credentials and secrets (`computer/src/host/main.ts:387-401`). [S]
- On host restart, a running container is adopted only if its first report names the record's session key within 5 seconds; otherwise it is stopped and the next message resumes the thread. A container that is already stopped is left; the next message resumes it. Containers without a record are removed at start (`computer/src/host/sandbox/sweep.ts:1-16, 142-159`). The sandbox check description states that a runner "exits when idle leaving its container, and the next message resumes the same container with its home intact" (`computer/README.md`, `sandbox-check` row). [S]
- A session with an open terminal is not suspended for idleness (`computer/src/host/api-host.ts:30-32`; also `docs/api/terminals.mdx:41`). [S]
- This is process exit plus a kept container and home, not a provider-native memory pause. [I]

### Cloudflare Workers and Durable Objects

- `services/managed-agents/wrangler.jsonc:36-69` binds, among others, `AccountDurableObject`, `SessionDurableObject`, `ComputerDurableObject`, `SessionLogDurableObject`, `MemoryDurableObject`, `DeploymentPoolDurableObject`, `WorkIndexDurableObject`, `OrgDurableObject` and `SlackDurableObject`, plus R2 buckets for session-log blobs and attachments. [S]
- `ComputerDurableObject` is one per organization (named by account id): computer lifecycle, the hibernatable host WebSocket, dispatch, session secrets, Slack queue, and (reused for other names) connect-code routing and the warm computer pool (`services/managed-agents/src/actors/computer/durable-object.ts:1-64`). Billing comments say Claude Code spends the organization's managed model key in this public description (`durable-object.ts:56-58`). [S]
- `SessionDurableObject` is a large SQLite-backed object (session row, turns, questions, Slack progress, alarms) for the managed-agent / serverless path (`services/managed-agents/src/edge/session-do.ts:1` and `1455-1520`). [S]
- `SessionLogDurableObject` is one per computer session, named by its `cs_` id, "written only by the Computer DO", and is what HTTP event reads hit (`session-log/durable-object.ts:1-8`). [S]
- The workerd runtime Worker binds `OpenCodeSessionDurableObject` (`wrangler.workerd.jsonc`). [S]
- A separate `cloudflare-workers/api-edge` worker binds other classes (`CreditAccount`, and in config `PoolStock`, `VmSession`). [S]

## Limits and unknowns

Inspected: the read-only clone at commit `5b536c946fb04359cd1bacbaef925b97f5dd7fe6`. Nothing was executed. Official Claude Code and Codex docs were already covered in `HARNESS_HEADLESS.md` and `CREDENTIALS_AND_LOGINS.md`; this note is source only.

Not in this tree, and therefore not claimed: the hosted subscription-routing overlay (`model-subscriptions.ts`, `token-check.ts`, `agent-connect.ts`, `connect-codes.ts` and related modules named in `model-access.ts:8-16`). Per-user connect, Claude token probe, and hosted refresh/defer behavior exist only as interfaces, CLI, self-host storage, and comments.

Not verified: whether Anthropic or OpenAI permit this store-and-proxy pattern (still Q14 / B-20 / B-21); whether OpenAI always rotates refresh tokens (B-19 is only informed, not settled by a vendor document); whether boat.dev uses this same capture or has a vendor agreement (B-22's agreement half); the exact Claude setup-token lifetime as enforced by Anthropic (B-18); any OpenCode headless flags, because Calvin does not start OpenCode.

The top-level README's "git-backed store" and "Claude Code, Codex or OpenCode" in Podman are documentation claims that the inspected source does not fully support. Where they conflict, this note follows the source.

## Research recommendation

**Recommendation:** adapt the model-proxy injection path and the CLI capture rules (fresh `setup-token` or a fresh ChatGPT PKCE login, never read the user's existing local login files, never write the secret on the client, never put the real secret in the sandbox). Treat one long-lived Agent SDK or `codex app-server` process per warm session, with exit on idle and resume by stored id, as a proven alternative for P3.2 Q12, not as a silent change of P3.2 D1. Refresh ChatGPT tokens on the control plane (60 seconds early; keep the previous refresh token when none is returned) instead of writing `auth.json` into the sandbox.

**Considered:** keep P3.3's pass-1 injection (real values in environment variables and a Codex file inside the sandbox). That still works, but it leaves secrets readable to anything in the sandbox and keeps the Codex refresh race that Q16 was invented to contain. OpenComputer's proxy removes both issues without bringing a login into the sandbox.

**Why / consequences:** P3.3 can prefer a proxy (or any egress injector that keeps the secret outside the sandbox) in v1, and can narrow B-19 / Q16 to control-plane refresh rather than per-sandbox files. B-13 (print-mode API key approval) is not settled, because OpenComputer does not use print mode. B-22 is only partly helped: the technical capture is no longer known only from boat.dev's marketing. Q14 remains a legal gate. Do not treat the public repo as proof that hosted per-user subscription routing is fully open-sourced.

**Do not copy:** OpenComputer's hardcoded OpenAI OAuth client id; the assumption that agentbase will run a fleet of rootless Podman VMs (the owner chose provider sandboxes); Slack-first product shape; the stale README claim that Calvin starts OpenCode; any invented headless flags.

## Technical references

Base for local paths: `/workspace/opencomputer-readonly` at `5b536c946fb04359cd1bacbaef925b97f5dd7fe6`.

### Source documentation

- `README.md` and `computer/README.md` (host, Podman, idle, env). The top-level README over-claims OpenCode in Calvin and a git-backed session store; prefer the files cited above.
- `computer/modelproxy/README.md` (proxy profiles, refusals, binder protocol).
- `services/managed-agents/src/workerd-runtime/README.md` (OpenCode in a Durable Object).
- `docs/api/overview.mdx` and `docs/api/events.mdx` (journal cursors and 409 reset).

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `computer/src/runner/harness/claude/process.ts` | How Claude Code is actually started |
| `computer/src/runner/harness/codex/harness.ts` and `config.ts` | How Codex is started and that `auth.json` is never written |
| `computer/src/runner/harness/claude/model-env.ts` and `computer/modelproxy/README.md` | Placeholder plus proxy, not a real secret in the sandbox |
| `cli/src/commands.ts` (connectComputerSubscription) and `cli/src/computer-connect.ts` | Setup-token capture and "never read local login files" |
| `cli/src/codex-oauth.ts` and `services/managed-agents/src/connections/codex.ts` | ChatGPT PKCE and refresh |
| `services/managed-agents/src/actors/computer/held-for-org/model-access/model-access-impl.ts` | Public build has no subscription-routing overlay |

#### P1 — implementation detail

| File / source | When to open it |
|---------------|-----------------|
| `computer/src/runner/harness/claude/translate.ts`, `inbox.ts`, `resume.ts` | Event mapping, streaming input, resume rules |
| `computer/src/host/gateway-link.ts`, `api-spool.ts`, `src/api/journal.ts` | Reconnect, replay, local journal |
| `computer/src/host/main.ts`, `host-config.ts`, `sandbox/sweep.ts`, `launch.ts`, `sandbox/podman-args.ts` | Idle exit, Podman start, adopt on restart |
| `computer/src/workspaces/index.ts` | Git worktrees for workspace files |
| `services/managed-agents/src/actors/computer/durable-object.ts`, `src/actors/session-log/durable-object.ts`, `src/edge/session-do.ts`, `wrangler.jsonc` | Durable Object roles |
| `services/managed-agents/src/selfhost/setup.ts`, `account.ts` | Encrypted self-host Claude credential |
| `computer/deploy/vm/sandbox.sh` | Rootless Podman install |

### See also

- [Open-source alternatives](../../phase-1/indexing/OPEN_SOURCE_ALTERNATIVES.md) (README-only sketch, now qualified by this note).
- [Harness headless modes](HARNESS_HEADLESS.md).
- [Credentials and subscription logins](CREDENTIALS_AND_LOGINS.md).
