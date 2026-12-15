# ACP integration: any ACP client starts agent sessions on several machines through agentbase

Status: design, 2026-12-14. Nothing here is implemented.

**Labels used in this document.** Every claim carries one of these when it is not obvious:

- **[repo]** read in this repository's code on 2026-12-14 (file named).
- **[spec]** read in the ACP v1 documentation at agentclientprotocol.com on 2026-12-14.
- **[zed-docs]** read in Zed's External Agents page on 2026-12-14.
- **[unverified]** not checked. Each one is listed in section 13 with the check that settles it.

## 1. What this builds

An ACP client (T3 Code, Zed, any other) launches `agentbase acp --machine <name>` as a local stdio subprocess. That process is a thin adapter. It turns ACP calls into calls on the local agentbase server's HTTP API. The server runs Claude Code in a sandbox (or on a device) and streams the work back. The adapter turns it into `session/update` notifications.

Out of scope, by decision: any cloud service, any tunnel, any remote ACP transport, any call from the server into the user's computer.

## 2. What the repository already has, and what it lacks

Read before designing, because it moves three things.

| Fact | Where | Effect on the design |
|---|---|---|
| The sandbox adapter already has `start` (detached `setsid`, log to `/tmp/agentbase/<key>.log`), `poll` (liveness plus bytes from an offset, one exec), `kill` (process group). | `src/sandbox/adapter.ts` [repo] | The decided "detached process, read the log by offset" is already built. The turn runner reuses it. |
| `workspaceCommand` clones a repo once per sandbox and makes one worktree per session on branch `agentbase/<id>` from `origin/HEAD`. `RepoUrl` accepts only https, ssh and `git@` URLs. | `src/session/workspace.ts` [repo] | The project model is half built. It needs a base commit instead of `origin/HEAD`. |
| The Claude login (a credentials file) is sealed server-side, placed in the sandbox with `deliverSubscription`, and read back with `readBackSubscription` when a session ends. | `src/claude/native.ts`, `POST /subscriptions`, `POST /claude-session/end` in `src/api/server.ts` [repo] | Decision 4 matches the current code. The gateway is not in the model path for these sessions. |
| Machines are `GET/POST/DELETE /machines`; a device is a machine whose daemon long-polls `/device/poll` and runs `sh -c` jobs, posting stdout back at the end. | `src/api/server.ts`, `src/cli/daemon.ts` [repo] | The device runner can implement the same `start/poll/kill` over jobs. Streaming is job-by-job, which is why devices come later. |
| `SandboxGoneError` maps to HTTP 410; `ProviderTimeoutError` exists. | `src/api/server.ts`, `src/sandbox/adapter.ts` [repo] | The failure states already have typed causes. |
| The only Claude Code launch is interactive: `--permission-mode acceptEdits`, `--settings` carrying allow and deny rules, `--mcp-config`. There is no `claude -p` command in `src/harness/claude-code.ts`. | `src/harness/claude-code.ts` [repo] | **There is no headless turn command and no turn route today.** The README's `/sessions/:id/messages` table is stale: `server.ts` serves `/machines`, `/providers`, `/subscriptions`, `/claude-session*`, `/connections`, `/device/*`. The turn API in section 4.4 is new work. |
| The baseline comment says whatever would prompt is denied "since nobody is there to answer". | `src/harness/claude-code.ts` [repo] | Same premise as the brief. The exact headless behavior is still [unverified] (section 13). |

## 3. Architecture

```
 user's computer                                                          sandbox (any provider in src/sandbox/index.ts)
┌──────────────────────────────┐                                         ┌──────────────────────────────────────────┐
│ ACP client (T3 Code | Zed)   │                                         │ ~/.agentbase/repos/<hash>   (one clone)  │
│   │ stdio, JSON-RPC (ACP)    │                                         │ ~/.agentbase/sessions/<id>/home/work     │
│   ▼                          │                                         │   = git worktree, branch agentbase/<id>  │
│ agentbase acp --machine X    │   HTTP 127.0.0.1, owner token           │ claude -p --output-format stream-json    │
│  ├ profile (per client)      │ ──────────────────────────┐             │   detached, log: /tmp/agentbase/<k>.log  │
│  └ CORE ADAPTER              │                           ▼             │ PreToolUse hook ⇄ approvals/<id>.req/.ans│
└──────────────────────────────┘             ┌───────────────────────┐   └──────────────▲───────────────────────────┘
                                             │ agentbase server      │  provider SDK:   │
                                             │  turn API, events     ├─ create/exec/ ───┘   (outbound only)
                                             │  runner (sandbox |    │   suspend/resume
                                             │          device)      │
                                             │  SQLite, vault        │   device: daemon dials out to /device/poll
                                             └───────────────────────┘
 Claude Code → model: direct, with the login placed in the sandbox. The gateway serves connectors only.
```

Two processes on the user's computer, one boundary at the HTTP API. The adapter holds no provider key and no Claude login. It holds the owner token, read from `~/.agentbase/config.json` (the repo has no environment variables [repo: README, Configuration]; this is also why neither client needs `env`).

### 3.1 What is generic and what is client-specific

| Part | Generic (core) | Client-specific (profile) |
|---|---|---|
| ACP framing, request/response, notifications, version negotiation | yes | only the preferred version and the answer to an unknown one |
| Session mapping ACP `sessionId` ↔ server session ↔ Claude session id | yes | none |
| Project resolution from `cwd` (git root, `origin`, base commit, clean check) | yes | `cwd` normalization quirks |
| Event normalization (`stream-json` line → ACP update) | yes | none |
| Permission request building and answer handling | yes | how many options to offer, wording |
| Capability degradation | yes, driven by what the client declared | the declared defaults when a client declares nothing |
| Failure messages | yes (one text per cause) | where the message goes if a client hides errors |
| Server turn API, runners, lifecycle, secrets | yes (server) | never |
| Configuration of the command | none | the profile's documented example |

Rule that keeps the core clean: the core reads **declared capabilities** from `initialize`, never the client's name. A profile can only set defaults and rewrites; it cannot call the server API.

## 4. The shared core

### 4.1 Adapter: ACP handling

`agentbase acp --machine <name> [--client <id>] [--permissions ask|edits|all] [--local-changes refuse|ignore|patch]`

Arguments are one token each, so the T3 rows and Zed `args` array take them as given, with no shell expansion [brief].

| Item | Behavior |
|---|---|
| Transport | Newline-delimited JSON-RPC on stdin/stdout. Nothing else is written to stdout. Logs go to stderr and to `~/.agentbase/logs/acp-<machine>.log`. |
| Version | Replies with the client's `protocolVersion` if the adapter implements it, else the latest it implements [spec]. The adapter implements v1. A client that asked for a preview v2 gets 1 back; T3 is said to fall back to v1 [brief, unverified]. |
| `agentInfo` | `name: "agentbase"`, `title: "agentbase · <machine>"`, `version`. [spec: both fields exist and SHOULD be sent] |
| `agentCapabilities` | `loadSession: false`; `promptCapabilities: {image: false, audio: false, embeddedContext: true}`; `mcpCapabilities` omitted. `text` and `resource_link` are always accepted [spec]. |
| `authMethods` | Empty by default. When the Claude login in the sandbox is expired, `session/prompt` fails with an `auth_required`-style error and text (section 9). `auth.terminal` is not relied on: T3 advertises `terminal` false [brief], and `auth.terminal` is a separate flag [spec]. |
| `initialize` makes no network call | It must succeed even if the machine is offline, so the client lists the agent as available and shows our error text later, on `session/new`. An optional bounded check (≤1.5 s) fills `agentInfo.title` with the state, never fails the call. |

### 4.2 Session mapping

```
ACP sessionId  ==  server agent_session id (uuid)  ──►  machine, repo url, base_sha, branch agentbase/<id>,
                                                          claude_session_id, policy, state, last_event_id
```

- One ACP session is one server session is one worktree on one branch.
- One `session/prompt` is one **turn**: `claude -p --output-format stream-json --resume <claude_session_id> ...` run detached [brief]. The first turn creates the Claude session id with `--session-id` (the interactive launch already does so [repo]).
- The prompt text is written to a file in the sandbox with the existing base64 file helper (`writeFile` in `src/claude/native.ts` [repo]) and read from stdin or a flag file. It is never interpolated into a shell string.
- `session/new` returns immediately after the server has accepted the session; the clone and worktree are made by the first turn's start command, so the client is not blocked on a slow clone.
- Checkpoint rollback in T3 starts a fresh agent session with the kept history [brief]. The adapter treats it as an ordinary `session/new`; the history arrives inside the first prompt. Nothing special is built, and the old session's worktree is left to idle out.
- `loadSession` is false in phases 1–3. The ACP spec also has `session/resume` and `additionalDirectories` [spec]; neither is advertised.

### 4.3 Project resolution (the project is a git repository)

The adapter runs `git` on the **client's computer**, in the `cwd` the client sent. `cwd` must be absolute [spec].

| Step | Command | Result |
|---|---|---|
| 1 | `git -C <cwd> rev-parse --show-toplevel` → root; `cwd` relative to root is kept as `subdir`. No repository: empty workspace, with a notice | notice: `"<cwd>" is not in a git repository, so this session starts with an empty workspace.` |
| 2 | `git -C <root> rev-parse --verify HEAD`. No commit: empty workspace, with a notice | notice: `This repository has no commits yet, so this session starts with an empty workspace.` |
| 3 | `git -C <root> remote get-url origin` → normalized (`git@github.com:o/r.git` → `https://github.com/o/r.git`; checked with the existing `RepoUrl` regex [repo]). No usable origin: the commit goes as a bundle | none |
| 4 | `git -C <root> branch -r --contains <HEAD>`: on origin, the sandbox clones it; otherwise `git bundle create - HEAD` is sent | none |
| 5 | `git -C <root> status --porcelain` non-empty: the working tree is built as a patch on HEAD with a temporary index (`GIT_INDEX_FILE`), so the user's index is untouched. It holds changed and new files that are not ignored, minus secret-named files (`.env*`, `*.pem`, `id_*`, `*.key`, `credentials*`). A file whose change matches a credential pattern is left out, one at a time. The patch goes with the bundle of HEAD (not origin), so it applies to the same commit. Over `maxPatchBytes` (1 MiB), no patch is sent. | notices name the left-out files and kinds (never the values), or say the changes are in the sandbox |

No step refuses the session: the project is what the folder holds, and the client is told what the sandbox got. The sandbox gets HEAD, with the working tree's changes applied on top as a patch (`git apply --binary`, once per session, guarded by a marker file). The patch is uploaded once with the bundle and kept with the session [decided]. The sandbox clones `origin`, then `git worktree add -b agentbase/<id> <work> <base_sha>` (replaces `origin/HEAD` in `workspaceCommand` [repo]). The Claude working directory is `<work>/<subdir>`.

### 4.4 Server turn API (new)

All routes take the owner token like the rest of the API [repo]. Names avoid "acp" so the API is client-neutral.

| Method | Route | Body / result |
|---|---|---|
| `POST` | `/agent-sessions` | `{machine, repo, base_sha, subdir, policy, model?}` → `{id, state, machine:{name,kind,state}, branch}`; `404` unknown machine, `409` machine busy creating |
| `POST` | `/agent-sessions/:id/turns` | `{text}` → `{turn, state}`; one running turn per session, else `409` |
| `GET` | `/agent-sessions/:id/events?after=<event id>` | SSE of normalized events, resumable by event id (same pattern as the planned session stream [repo: README]) |
| `POST` | `/agent-sessions/:id/cancel` | kills the turn's process group; pending approvals are denied |
| `POST` | `/agent-sessions/:id/approvals/:approval` | `{decision: allow_once|allow_always|reject_once|reject_always}` |
| `POST` | `/agent-sessions/:id/end` | final push, read back the login, release |
| `GET` | `/machines` | extended with `state` (`ready|suspended|offline|provider_down|gone`) and `kind` (`sandbox|device`) |

Events (stored before they are streamed, so a dropped connection resumes): `status` (resuming, cloning, running), `text`, `thinking`, `tool_start`, `tool_end`, `plan`, `approval_request`, `turn_end {reason}`, `error {code,message}`.

### 4.5 Event normalization: Claude `stream-json` → ACP

The server parses log lines (one JSON object per line; top-level shapes captured, section 13); the adapter maps events to `session/update`. ACP names below are [spec].

| Server event (from Claude) | ACP `session/update` | Notes |
|---|---|---|
| assistant text | `agent_message_chunk` | Chunks only if partial messages are emitted; otherwise one chunk per message [unverified]. |
| thinking | `agent_thought_chunk` | |
| tool use `Read`, `Grep`, `Glob`, `LS` | `tool_call` kind `read` / `search` | `locations` from the path argument |
| tool use `Edit`, `Write`, `MultiEdit` | `tool_call` kind `edit`, `content: diff {path, oldText, newText}` | `path` made absolute against the **client's** root so the client can show it; not read from the client |
| tool use `Bash` | `tool_call` kind `execute`; output as `content` text on `tool_call_update` | Never the `terminal` content type: the command ran in the sandbox |
| `WebFetch`, `WebSearch` | kind `fetch` / `search` | |
| `TodoWrite` | `plan` | |
| tool result | `tool_call_update` status `completed` or `failed` | |
| final `result` | response to `session/prompt`: `end_turn` | Max turns → `max_turn_requests`; max tokens → `max_tokens`; model refusal → `refusal` |
| cancelled | any pending updates first, then `cancelled` | The spec requires `cancelled`, never an error, after a cancel [spec] |
| `status` event | a `tool_call` kind `other`, title `Resuming sandbox laptop-dev`, `in_progress` → `completed` | The only portable way to show progress in both clients |

### 4.6 Permission model

**What is given:** headless Claude Code denies tools not on its allow list [brief; repo comment]. **What the client does:** it answers `session/request_permission` itself, T3 by thread mode (Supervised, Auto-accept edits, Auto, Full access) [brief].

**Design: the client decides, the sandbox only asks.** The adapter does not need to know the thread's mode. Anything not on the sandbox allow list is sent to the client as a permission request; a client in an automatic mode answers at once, a supervised one shows a prompt. This works for any client without a per-client table.

The sandbox side is set by `--permissions`:

| `--permissions` | Claude flags | Allowed without asking | Asked through the client |
|---|---|---|---|
| `ask` (default) | `--permission-mode default`, `--settings` allow: `Read, Grep, Glob, LS`; deny list (below) | read-only tools | everything else: `Edit, Write, Bash, WebFetch, MCP` |
| `edits` | `--permission-mode acceptEdits` plus the same allow | reads and file edits | `Bash`, web, MCP |
| `all` | `--permission-mode bypassPermissions` (value confirmed, section 13) | everything except the deny list | nothing. Sandbox machines only: refused on a device (not isolated, section 10) |

Mapping from client modes (a starting profile, not logic):

| T3 thread mode | Recommended machine card | What happens |
|---|---|---|
| Supervised | `--permissions ask` | Each non-read tool opens a prompt. |
| Auto-accept edits | `--permissions ask` | T3 auto-answers edit requests; shows prompts for the rest [brief]. Each answer costs one round trip. |
| Auto | `--permissions ask` or `edits` | T3 decides. `edits` removes the edit round trips. |
| Full access | `--permissions all` | No round trips. Different card, because the flag is per command. |
| Zed | `ask` or `edits`; Zed's own permission settings decide what it auto-answers [unverified] | |

The deny list is always on: `Bash(rm -rf *)`, `Bash(git push --force*)` (both already in the repo's defaults [repo: `harness.test.ts`]) plus reads of the login file path. It is a guard against mistakes, not a boundary (section 10).

**Approval round trip (supervised path)**

1. `PreToolUse` hook, configured through `--settings` on the command line (no file added to the working tree [repo: claude-code.ts comment L1]), runs a small script for every tool not on the allow list.
2. The script writes `/tmp/agentbase/<session>/approvals/<n>.req.json` (`{tool, input, cwd}`), then polls for `<n>.ans.json`, up to a timeout (default 10 min), then answers `deny`.
3. The server's poll command already reads the log by offset in one exec. It also lists `approvals/*.req.json` and prints new ones in the same exec, so there is no extra provider call per poll.
4. The server stores an `approval_request` event. The adapter sends `session/request_permission {sessionId, toolCall, options}` with four options of kind `allow_once`, `allow_always`, `reject_once`, `reject_always` [spec].
5. The client's outcome is `selected {optionId}` or `cancelled` [spec]. The adapter posts the decision. The server writes `<n>.ans.json` with one exec (write to a temp name, then `mv`, so the hook never reads half a file).
6. The hook returns allow or deny to Claude, which continues or reports the denial to the model.
7. `allow_always` adds the rule `Tool(specifier)` to the session's rule list. The next hook call checks the list first. Scope: this session only.
8. `cancelled`, a client that is gone, or the timeout → deny.

The approval mailbox is **not a security boundary**: the agent shares the user and can write the answer file. See section 10.

Alternative considered: Claude's `--permission-prompt-tool` (an MCP tool that answers prompts). The installed Claude Code (2.1.346) does not have it, so the file hook is the only mechanism. Whether the hook can block a headless run is still open (section 13).

### 4.7 Runner: device vs sandbox

The adapter does not differ. The server's runner has one interface (`ensure`, `start`, `poll`, `kill`, `run`):

| | Sandbox runner | Device runner |
|---|---|---|
| `ensure` | create or resume through the provider SDK | check the daemon answered a poll recently |
| `start/poll/kill/run` | `driver.exec` [repo] | a job on `/device/poll`, result on `/device/result` [repo] |
| Suspend on idle | yes | no (the computer is the user's) |
| Failure | provider timeout, sandbox gone | `device <name> is offline` [repo: README] |
| `--permissions all` | allowed | refused |
| Latency per poll | one provider call | one long-poll cycle; streaming is a later step [decided] |

What the client sees differs only in `machine.kind` (shown in the title) and in the text of failures.

## 5. Client profiles

A profile is one file. It exports:

```ts
export interface ClientProfile {
  id: string;                                   // "t3code" | "zed" | "generic": zod-checked, the --client enum
  preferredVersion?: number;                    // answered when the client asks for a version the adapter does not implement
  defaults: { permissions: PermissionMode };    // the --permissions default; the flag overrides it
  normalizeCwd: (cwd: string) => string;
}
```

What a profile needs from the core, and nothing more: the protocol version, the permission default, and the right to rewrite `cwd`. It has no access to the server, to the machine, or to the event stream. Implemented in P21.5 (`src/acp/profiles/profile.ts`); `matches` was dropped, because the profile is chosen from the command line before the client's `initialize` arrives. Client-specific details are in [acp-clients.md](acp-clients.md).

### 5.1 T3 Code

| Item | Value |
|---|---|
| Configured in | Settings → Providers → Show more: a local ACP command; the executable and each argument in its own row, no shell expansion [brief, unverified UI] |
| One card per machine | Card name `laptop-dev`; rows below |
| Protocol | Negotiates ACP v2 preview and falls back to v1 [brief]. Adapter answers 1. |
| Client capabilities | `fs` false, `terminal` false [brief] → adapter never calls `fs/*` or `terminal/*` (it never needs to: the agent works in the sandbox) |
| Approvals | Answers by thread mode: Supervised, Auto-accept edits, Auto, Full access [brief] |
| `cwd` | Project folder the thread was started in [unverified: root or a subfolder] |
| History | Rollback starts a fresh session with kept history [brief] |

Configuration, one row each:

```
Executable   agentbase
Argument 1   acp
Argument 2   --machine
Argument 3   laptop-dev
Argument 4   --permissions         (optional)
Argument 5   ask                   (optional)
```

Add a second card `build-box` with `build-box` in Argument 3. Same executable.

### 5.2 Zed

| Item | Value |
|---|---|
| Configured in | Agent Settings → External Agents → Add Agent → Add Custom Agent, which opens settings with an `agent_servers` entry [zed-docs] |
| Fields | `type: "custom"`, `command`, `args`, optional `env` [zed-docs] |
| Protocol, capabilities Zed advertises, how it shows approvals, how it reports `cwd` | **[unverified]**; the docs page does not state them. Phase 0 reads them from `dev: open acp logs`, which shows the messages between Zed and the agent [zed-docs] |
| Remote projects (SSH, dev containers) | Out of scope: the docs say to check each agent's setup for remote projects [zed-docs]. The adapter reads git on the machine it runs on. |

```json
{
  "agent_servers": {
    "agentbase-laptop-dev": {
      "type": "custom",
      "command": "agentbase",
      "args": ["acp", "--machine", "laptop-dev"]
    },
    "agentbase-build-box": {
      "type": "custom",
      "command": "agentbase",
      "args": ["acp", "--machine", "build-box", "--permissions", "edits"]
    }
  }
}
```

The entry key is the name Zed shows [zed-docs: "the agent's name, which is also its key"]. Zed's example uses `~` in `args`; the adapter takes no path arguments, so it is not needed.

### 5.3 Generic profile and adding a new client

`generic` is the default and needs no code: it applies when no `--client` is given and no profile matches. A new compliant client works on day one with a command and a machine name.

To add one:

1. Run phase 0's capture against the client and read its `initialize`.
2. Add `src/acp/profiles/<id>.ts` exporting a `ClientProfile`.
3. Add its configuration example to `docs/acp-clients.md`.

No change to `src/acp/core/**`, to the server, or to the other profiles. Enforced by a test: the core directory imports nothing from `profiles/`.

Example config for a hypothetical editor: `command: agentbase`, `args: acp --machine <name>`, in whatever form that editor takes.

## 6. Request sequences

### 6.1 T3 Code: one new thread and one prompt

```
T3                     adapter (profile t3code)                server                    sandbox
 │ spawn agentbase acp --machine laptop-dev
 │ initialize{v:2 preview, fs:false, terminal:false}
 ├──────────────────────►│  (no network)
 │◄ initialize{v:1, agentInfo, caps} ────┤
 │ session/new{cwd:/home/me/shop}
 ├──────────────────────►│ git rev-parse, origin, ls-remote, status (local)
 │                       │ POST /agent-sessions{machine,repo,base_sha}──►│ ensure machine (resume if suspended)
 │◄ sessionId ───────────┤◄─ {id,branch:agentbase/<id>} ─────────────────┤
 │ session/prompt{text}
 ├──────────────────────►│ POST /turns ─────────────────────────────────►│ clone+worktree, place login, start claude -p
 │                       │ GET /events?after=0 (SSE) ◄── poll offset ────┤  detached, log growing
 │◄ update:tool_call(Read) ◄────────── tool_start ───────────────────────┤
 │◄ update:agent_message_chunk ◄───── text ──────────────────────────────┤
 │◄ request_permission{Bash: npm test} ◄─ approval_request ◄── .req.json ┤  hook waiting
 │ (Supervised: user clicks Allow once; Auto: answered at once)
 ├─ outcome selected ───►│ POST /approvals/n{allow_once} ───────────────►│ write .ans.json, hook returns
 │◄ update:tool_call_update(completed) ◄─ tool_end ──────────────────────┤
 │◄ session/prompt result{stopReason:end_turn} ◄─ turn_end ──────────────┤  server pushes agentbase/<id>
```

### 6.2 Zed: one new thread and one prompt

Same messages. The differences are the profile's: Zed's `initialize` is read in phase 0 (version, `fs` and `terminal` flags are [unverified]); the thread is started from the agent picker for the entry `agentbase-laptop-dev`; `cwd` is the worktree root Zed has open [unverified]; the permission request is shown in Zed's thread UI [unverified]. The adapter's calls to the server are identical.

## 7. ACP method map

| ACP | Direction | agentbase behavior |
|---|---|---|
| `initialize` | client → agent | Section 4.1. No network. |
| `authenticate` | client → agent | Not offered (`authMethods: []`). |
| `session/new` | client → agent | Resolve project (4.3), `POST /agent-sessions`. `mcpServers` ignored; a one-time `agent_message_chunk` says how many were ignored (they would run on the wrong computer). |
| `session/load`, `session/resume` | | Not advertised. |
| `session/prompt` | client → agent | `POST /turns`, stream updates, respond with the stop reason. `resource_link` under the root becomes a relative path; `embeddedContext` is inlined as text after a secret scan. |
| `session/cancel` | client → agent (notification) | `POST /cancel`; flush updates; respond `cancelled` [spec]. |
| `session/set_mode` | client → agent | Only if the adapter advertises modes. It does not in phase 1 (policy is the command flag). |
| `session/update` | agent → client | Table 4.5. |
| `session/request_permission` | agent → client | 4.6. |
| `fs/read_text_file`, `fs/write_text_file` | agent → client | **Never called**, whatever the client declares: the files are in the sandbox. An editor's unsaved buffer is local work and is not sent. |
| `terminal/*` | agent → client | **Never called**, whatever the client declares: it would run commands on the wrong computer. |

## 8. Resolutions to the open questions

**1. Permissions.** Section 4.6. The client decides; the sandbox asks through a hook-and-files round trip; `--permissions` sets the baseline per machine card.

**2. Uncommitted or unpushed local work.**

| Case | Phase 1 default | Option |
|---|---|---|
| Commit not pushed | Refuse, with the `git push` command | none |
| Tree dirty | Refuse | `--local-changes=ignore`: start from the pushed commit and say so in the first message |
| Tree dirty, user wants it | not offered | `--local-changes=patch` (phase 5) |

Patch design (phase 5): the adapter builds `git diff` for tracked files and the text of untracked files, never ignored files. Excluded by name regardless: `.env*`, `*.pem`, `id_*`, `*.key`, `credentials*`. The remaining text goes through the repo's secret scanner (`src/credentials/secret-scan.ts` [repo]); any hit refuses the patch and names the file and kind, not the value. The file list is shown to the user as a `request_permission` before sending. The patch goes as a base64 file through exec and is applied in the worktree, then committed on the session branch so it is visible in the push. Size limit 1 MiB.

Why refuse first: sending a working tree is the highest-risk path, a partial diff silently drops files, and git is the project model.

**3. Credentials for private repositories.** The existing GitHub connection (`connect github`, a sealed token [repo: README]) is used by the **server's** clone, fetch and push execs only: the token is passed in that one command's environment through `GIT_ASKPASS`, never written to a file or the remote URL. The agent process cannot push. The server pushes `agentbase/<id>` after each turn that made commits. Trade-off: the agent cannot open a pull request or fetch other private repos. Hosts other than GitHub and Bitbucket (connectors exist [repo]) are public-only.

**4. The Claude login inside the sandbox.** The login (refresh token included [repo: `CredentialsFile`]) is placed in the sandbox and Claude Code calls the model directly [decided].

| Gains | Costs |
|---|---|
| No proxy and no tunnel; provider-independent; no inbound path to the user's computer | Anything that runs in the sandbox can read it: the agent, repo scripts, dependencies, a prompt-injected instruction. Open egress on providers that cannot restrict it [repo: `docs/no-proxy-plan.md`] means it can leave. |
| Works with suspended sandboxes | The provider can read the disk, and a suspended snapshot keeps the file. |
| Direct, so no extra latency | The gateway was built to keep credentials out [repo: README "Why it's built this way"]; this reverses that for the model credential only. Connectors still go through the gateway. |
| | Token refresh happens in the sandbox; it is read back at session end [repo: `readBackSubscription`]. Two sandboxes sharing one refresh token may invalidate each other [unverified]. |
| | Using a subscription login this way is a legal question the phase plan already flags (Q14) [repo: `phases/README.md`]. |

Mitigations: one copy per session, removed at `end`; the existing expiry [repo: `SUBSCRIPTION_MS`]; prefer a spend-limited API key where the user has one; the machine's state line shows the credential mode; the deny list names the login path.

**5. Session lifecycle.**

| State | Trigger | What the user sees |
|---|---|---|
| `ready` | created or resumed | nothing |
| `running` | a turn is live | streaming |
| idle | turn ended, no pending approval | nothing |
| `suspended` | server timer: no turn for the grace period [repo: README, idle pause] | nothing until the next prompt |
| resuming | next `session/prompt` | `Resuming sandbox laptop-dev` (kind `other` tool call) |
| `gone` | `SandboxGoneError` [repo] | error; see below |
| `provider_down` | `ProviderTimeoutError` [repo] | error with retry text |

The turn is a detached process, so a provider outage during a turn does not stop it: the server keeps polling from the stored offset and resumes when the provider answers. After three failed polls the adapter sends a `status` message, not an error.

Sandbox gone: the default is an **error** on `session/prompt` that names the branch `agentbase/<id>` and whether it was pushed, because recreating silently would drop the Claude conversation. `--on-gone=recreate` starts a fresh Claude session on the pushed branch and says so in the thread; allowed only if the branch was pushed.

**6. Device vs sandbox.** Only the server's runner (4.7). The adapter is the same code.

**7. Failure states per client.** Section 9.

**8. Version and capability differences.** Section 4.1 and 7 for the rule; the table:

| Difference | Behavior |
|---|---|
| Client asks for a newer version | Answer the latest implemented (1). Client may disconnect [spec]. |
| `fs` false (T3) or true | Not used either way. |
| `terminal` false (T3) or true | Not used either way. |
| `promptCapabilities` (what the client sends) | `embeddedContext` accepted; `image`, `audio` not advertised, so the client does not send them [spec]. |
| Client sends `additionalDirectories` | Not advertised; ignored. |
| Client has no mode UI | No modes advertised; policy comes from the flag. |
| `session/update` variants the client ignores | Core uses only the common ones (message, thought, tool call, plan). |

## 9. Failure states

| Failure | Detected | Message (the same text for every client) | T3 | Zed |
|---|---|---|---|---|
| `agentbase` not on `PATH` | the client's spawn fails | none from us. Docs list the full path as the executable. | Show the spawn error in the card [unverified how] | Zed shows its own error; `dev: open acp logs` [zed-docs] |
| Server not running | adapter, first HTTP call | `agentbase is not running. Start it: systemctl --user start agentbase` | error on `session/new` | same |
| Owner token missing or refused (`401`) | adapter | `The agentbase token was refused. Run: agentbase init` | same | same |
| Machine unknown | `404` | `No machine named "laptop-dev". See: agentbase machines list` | same | same |
| Device offline | runner | `Machine "laptop-dev" is offline. Start its daemon: agentbase daemon --token <token>` | error in thread | error in thread |
| Provider down | `ProviderTimeoutError` | `e2b did not answer in 60 s. The work is safe; send the message again.` | same | same |
| Sandbox gone | `410` | `The sandbox for "build-box" was removed. Branch agentbase/<id> was pushed.` | same | same |
| Claude not installed in the sandbox/device | `command -v claude` in `ensure` | `claude is not installed on "laptop-dev".` | same | same |
| Claude login expired | turn result carries an authentication error [shape from a no-login proxy, section 13] | `The Claude login on "build-box" expired. Run: agentbase login claude` | same | same |
| Repo not pushed or dirty | adapter | section 4.3 texts | same | same |

The adapter returns these as JSON-RPC errors on `session/new` or `session/prompt` and also writes the text to stderr. How each client renders an error is [unverified] and is the first thing phase 0 captures; the screens in the canvas show the intended presentation.

## 10. Security boundaries

| Boundary | Statement |
|---|---|
| Client ↔ adapter | stdio, same OS user. The adapter prints no token and no secret. |
| Adapter ↔ server | `127.0.0.1` plus the owner token from a 0600 file [repo: README, Configuration]. |
| Server → sandbox | outbound only, provider SDK. Nothing calls back [decided]. |
| Input to shell | machine names and keys match `^[\w-]+$`; repo URLs match `RepoUrl`; everything else goes as base64 files [repo: `quote`, `Key`, `RepoUrl`]. |
| **The sandbox is the boundary, the approval is not.** | The agent runs as one user that also owns the answer files, the hook script and the login. A prompt-injected agent can write `.ans.json` itself, or read the login. Approvals protect against mistakes, not against a hostile agent. They cannot be moved out of the sandbox without an inbound call, which is excluded. |
| Device | Not isolated. `--permissions all` is refused. The daemon should run as a dedicated OS user [repo: `docs/device-sandboxes.md`]. |
| Login | Section 8.4. |
| Repo token | Section 8.3. |
| Local files | Only pushed git content goes up, unless `--local-changes=patch`. Embedded context from the client is scanned. |

## 11. Phased build plan

| Phase | Delivers | Exit test |
|---|---|---|
| 0. Spike (1–2 days) | Capture T3 and Zed `initialize`, `session/new`, permission and error rendering with `dev: open acp logs` for Zed. Run headless Claude with hooks. Pin the ACP schema. Resolve the items in section 13. | A written note replaces each [unverified] it settles. |
| 1. Core, sandbox, no approvals | `POST /agent-sessions`, turns, events, cancel; headless command; adapter with the generic profile; project resolution; `--permissions edits` with a fixed deny list. | An ACP test client (script) runs a prompt on an e2b sandbox, streams, cancels. |
| 2. Approvals | Hook, mailbox, `request_permission`, `allow_always`. `--permissions ask`. | Scripted client: allow, reject, cancel and timeout each end correctly. |
| 3. T3 and Zed profiles, failure states | Both configurations, `agentbase acp --check`, messages in section 9, docs. | Both clients: new thread, prompt, permission, offline error, by hand. |
| 4. Lifecycle and git return | Idle suspend and resume, gone handling, push of `agentbase/<id>`, private repo clone. | A thread survives a suspend; a destroyed sandbox gives the section 9 text. |
| 5. Devices | Device runner over the daemon. | Same ACP script against a device. |
| 6. Later | `--local-changes=patch`, `loadSession`/`session/resume`, MCP forwarding, streaming device transport. | n/a |

## 12. Decisions still open

| # | Decision | Recommendation |
|---|---|---|
| D1 | Sandbox gone: error or recreate by default | Error; `--on-gone=recreate` opt-in. |
| D2 | Auto-push the session branch after each turn | Yes, by the server with a one-command token; off with `--no-push`. |
| D3 | Give the agent git credentials (pull requests) | No by default; per-machine opt-in later. |
| D4 | Approval mechanism: hook with files, or `--permission-prompt-tool` | Hook with files; revisit if the spike shows headless hooks cannot block. |
| D5 | Subscription login vs a spend-limited API key in sandboxes | Offer both; show the mode in the machine state; resolve the Q14 legal gate first. |
| D6 | Client closes mid-turn | Let the turn finish, deny new approvals, keep events 24 h; reattach needs `loadSession` (phase 6). |
| D7 | `initialize` status check (≤1.5 s) | Yes, in the title only; never fail. |
| D8 | Rename the stale README session table | Yes, in phase 1, with the turn API. |

## 13. Unverified claims and the check for each

Results from the P21.1 spike, 2026-12-14. Captures are in `spike/captures/` (gitignored, on this machine only). Status: **done** (settled), **partly** (some of the claim settled), **open** (not run; the reason is given).

**B-1: partly closed.** Closed: the headless flags, the bypass flag name, the absence of `--permission-prompt-tool` in the installed Claude Code (2.1.346), the top-level `stream-json` shapes, the auth-failure proxy, and the ACP schema pin. Still open: T3 Code and Zed behavior (neither client is installed on this machine), and headless tool denial and hooks (both need a logged-in model turn). P21.2 stays gated until the T3 and Zed captures exist.

| Claim | Check | Result |
|---|---|---|
| What T3 Code sends in `initialize` (name, versions, `fs`, `terminal`) and its `cwd` | Run `spike/stub-agent.ts` as the command in T3; read `spike/captures/stub-agent.jsonl`. | **open.** T3 Code is not installed here. The stub is ready and passes a scripted client (see below). |
| T3's card status rule, and where it shows spawn errors | Same capture; a failing command (`STUB_MODE=tool_failure` or `rpc_error`). | **open.** Same reason. |
| T3 permission mode names and that it answers `request_permission` by mode | Same, per mode. | **open.** Same reason. The stub offers the four option kinds from the schema and logs the answer. |
| What Zed advertises and how it shows approvals and `cwd` | `dev: open acp logs` [zed-docs] with the stub. | **open.** Zed is not installed here. |
| Zed behavior with remote projects | Out of scope; confirm from Zed docs when needed. | Unchanged (out of scope). |
| Claude headless: denies unlisted tools, `stream-json` field names, partial-message flag | `claude -p --output-format stream-json` in an empty config dir, no auth variables. | **partly.** Lines seen: `system/init`, `system/status`, `assistant`, `result`. `--include-partial-messages` and `--include-hook-events` are accepted. No model turn ran, so no tool or partial-delta lines were seen; tool denial is not verified. |
| `PreToolUse` hook can block and answer; hook timeout setting | Same run with a hook. | **open.** Needs a turn that calls a tool, which needs a login. The timeout key was not checked. |
| P21.4 hook (written, tested without Claude): the decision JSON (`hookSpecificOutput.permissionDecision`), the `"*"` matcher, the hook `timeout` in seconds, a failing hook blocks with exit 2, and the deny globs `Read/Edit/Write(**/.credentials.json)` | A logged-in headless turn that calls `Bash` in `ask` mode: the client's allow, reject and no-answer each end the turn as the design says, and the login file cannot be read. | **open.** `src/agent/approval-hook.sh` is tested under `sh` with `jq` (`src/agent/approval-hook.test.ts`), and the server and adapter with scripted fakes. The Claude side of each item above is from memory of Claude Code's hook format, not checked against the installed 2.1.346. Q4 stays open until this check runs. |
| `bypassPermissions` flag name; `--permission-prompt-tool` availability | `claude --help`. | **done.** Mode value `bypassPermissions` exists (choices: `acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk`, `plan`). Bypass flag: `--dangerously-skip-permissions`. **`--permission-prompt-tool` is not an option in 2.1.346**; it appears only in the help text of `--permission-prompts host\|none`. Section 4.6 is changed to match. |
| Authentication error shape on an expired login | Expire the login in a test sandbox. | **partly.** With no login, the assistant line has `error: "authentication_failed"` and `api_error: "no_credential"`, text "Not logged in · Please run /login". The `result` line has `is_error: true` but `subtype: "success"`; exit code 1. This is not an expired login, and its shape may differ. Classify on `is_error` and `api_error`, not `subtype`. Expired case open. |
| Two sandboxes sharing one refresh token | Two sandboxes, one login, force refresh in both. | **open.** Needs the user's Q5 choice. The probe copies no login. |
| Subscription use in sandboxes is permitted | Legal gate Q14 [repo]. | **open** (not a spike item). |
| ACP v1 schema version the adapter and its tests use (P21.1 step 6) | Pin the schema. | **done.** `@agentclientprotocol/sdk@2.15.0`, `schema/v1/schema.json`, sha256 `20733502…223fd2`; `ProtocolVersion` 1. Constants in `spike/acp.ts`. |

Stub check (not an ACP client): a scripted client drove `spike/stub-agent.ts` through `message`, `permission` (allow → tool call `completed`; reject → `failed`), `tool_failure`, and `rpc_error`, and a relative `cwd` was refused with `-32602`.

## 14. UI screens

The screens for T3 Code (settings cards, new thread, thread with permission, offline) and Zed (External Agents, new thread, thread with permission, offline) are in the design canvas published with this document. They are illustrative layouts, not copies of either product, and they mark which elements depend on unverified client behavior.
