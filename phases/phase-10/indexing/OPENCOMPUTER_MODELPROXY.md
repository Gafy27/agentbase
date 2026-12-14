# OpenComputer's model proxy: what it does and what does not transfer to remote sandboxes

**Kind:** module
**Source:** https://github.com/diggerhq/opencomputer, Apache-2.0, commit `5b536c946fb04359cd1bacbaef925b97f5dd7fe6`, read-only clone at `/workspace/opencomputer-readonly`. Files read: `computer/modelproxy/README.md`, `computer/modelproxy/profiles/default.json`, `computer/src/runner/harness/claude/model-env.ts`, `computer/src/runner/harness/codex/config.ts`, `services/managed-agents/src/edge/model-gateway.ts`. Earlier general notes: [OpenComputer source notes](../../phase-3/indexing/OPENCOMPUTER_SOURCE_NOTES.md).
**Concerns:** the Phase 10 objective: a model proxy that holds credentials while a sandbox holds a placeholder, for Claude Code and Codex.
**Verdict axis:** proposal
**Status:** draft

**Question:** How does OpenComputer's `oc-modelproxy` keep a real credential out of the sandbox, and which parts can agentbase reuse for sandboxes at E2B, Daytona and InstaBox?

## Answer in plain language

`oc-modelproxy` is a small Go reverse proxy that runs on the same machine as the harness. The harness is told its model address is the proxy and its key is a fixed placeholder. The proxy removes the client's `Authorization` and `X-Api-Key` headers, sets the real token from a named profile, and forwards to that profile's upstream. It only serves routes the profile lists. It never reads the request body and flushes the response as it arrives. It answers refusals in the provider's own error shape, and it records scalars only. [S]

What does not transfer is how it knows the caller. It identifies the calling process by the Unix socket and its process group, and a separate control socket hands it credentials in memory. A remote sandbox has neither, so agentbase needs a different caller rule: a per-turn placeholder checked against the database. [S for the source, I for the conclusion]

## Why it matters for this project

[P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D2 builds a small proxy in the agentbase repository and borrows the profile ideas: allowlisted routes, headers removed and set, a body that is streamed and never read, provider-shaped refusals, caps with a retry hint, and numbers-only telemetry. [I]

## How it works

For Claude Code, the harness environment clears every credential variable, sets the base address, puts the placeholder only in the variable the profile names (`CLAUDE_CODE_OAUTH_TOKEN` for a subscription, `ANTHROPIC_API_KEY` for an API key), and turns off nonessential traffic. The subscription profile requires the request to carry a Claude Code user agent, an app marker and the OAuth capability in `anthropic-beta`, and adds two account paths. For Codex, a per-session configuration declares a custom provider whose key variable holds the placeholder, with the Responses format, WebSocket support on, approvals off, history off, and always deletes `auth.json`. The only OpenAI profile is for an API key. [S]

The ChatGPT-login upstream appears only in the managed-agents gateway for OpenCode, and the platform's Codex relay answers "unavailable" in the public tree. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| The proxy removes client credential headers and sets the profile's header with the real token | `modelproxy/profiles/default.json`, `modelproxy/README.md` [S] |
| Routes are an allowlist per profile; unknown paths are refused | `modelproxy/README.md` [S] |
| Request body is streamed and not read; response flushed as it arrives | `modelproxy/README.md` [S] |
| Refusal kinds: credentials, unknown caller, unbound, caller cap, concurrency cap, held, upstream busy, route, websocket | `modelproxy/README.md` [S] |
| Caller identity is the Unix socket and process group; credentials arrive on a control socket and live in memory | `modelproxy/README.md`, `identity.go`, `control.go` [S] |
| Shipped profiles: `anthropic-key`, `claude-oauth`, `openrouter`, `openai-key`; no ChatGPT-login profile | `profiles/default.json` [S] |
| Codex config deletes `auth.json` and uses a placeholder key variable | `harness/codex/config.ts` [S] |
| The ChatGPT upstream for OpenCode is `chatgpt.com/backend-api/codex/responses` with a bearer token and an account header; the comment says an ordinary API request with a ChatGPT token is not the Codex contract | `edge/model-gateway.ts` [S] |
| The hardcoded OpenAI sign-in client id is in OpenComputer's refresh code and must not be copied | `edge/model-gateway.ts` [S] |

## Limits and unknowns

The proxy was read, not run. Its license is Apache-2.0, so adoption is allowed, but D2 does not adopt it. Whether the shipped Claude profile works against today's Claude Code with a remote base address was not tested (P10.1 B-72). No ChatGPT-login Codex path is in the public tree (B-75). [G]

## Research recommendation

**Recommendation:** adapt: build the proxy in the agentbase repository on the same pattern, with a per-turn placeholder as the caller rule.
**Considered:** adopt the Go binary with a binder (the caller identity does not fit); a hosted gateway (a third party would see tokens).
**Why / consequences:** one language, one vault, one database. Cost: stream handling is written and tested here.
**Do not copy:** the hardcoded OpenAI client id; the local Unix-socket identity; WebSocket support on in the first build.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| `computer/modelproxy/README.md` | Behavior and refusal kinds |
| `computer/modelproxy/profiles/default.json` | Which providers and routes |
| `computer/src/runner/harness/claude/model-env.ts` | What the Claude environment holds |
| `computer/src/runner/harness/codex/config.ts` | What the Codex configuration holds |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| `computer/modelproxy/*_test.go`, `bench_test.go` | Tests of the same behavior |

### See also

[P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D2, D5, D6; [P3.3](../../phase-3/PHASE3_P3.3_CREDENTIALS.md) D3.
