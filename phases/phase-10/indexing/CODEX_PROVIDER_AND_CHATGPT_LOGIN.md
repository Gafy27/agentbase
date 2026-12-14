# Codex providers and the ChatGPT login: what a proxy can do and what stays unverified

**Kind:** module
**Source:** OpenAI Codex documents read 2026-12-02: [Authentication](https://learn.chatgpt.com/docs/auth), [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference), [advanced configuration](https://learn.chatgpt.com/docs/config-advanced); Codex source and issue: [custom provider auth](https://github.com/openai/codex/blob/main/codex-rs/model-provider/src/auth.rs), [issue 60468](https://github.com/openai/codex/issues/60468). OpenComputer files in [its note](OPENCOMPUTER_MODELPROXY.md).
**Concerns:** the Phase 10 objective: Codex through the proxy with an OpenAI API key or a ChatGPT login.
**Verdict axis:** live
**Status:** draft

**Question:** How can Codex be pointed at a proxy with a placeholder, and does a ChatGPT login work that way?

## Answer in plain language

An OpenAI API key works through a proxy. Codex accepts a custom model provider in its user-level configuration with a base address, the name of an environment variable that holds the key, the Responses wire format, and an optional WebSocket flag. The placeholder goes in that variable and the proxy swaps in the real key. This is the pattern OpenComputer ships for Codex. [S]

A ChatGPT login does not have a verified path. Codex's own documented proxy route sets `requires_openai_auth`, which makes Codex read real tokens from `auth.json` in the sandbox, and then ignores the key variable; that defeats the point. OpenComputer's gateway for another harness forwards ChatGPT tokens to `chatgpt.com/backend-api/codex/responses` with an account header, but its public proxy has no such profile and its Codex relay is unavailable. No source shows the Codex binary accepting a placeholder and a custom address with a ChatGPT login. [S, G]

## Why it matters for this project

[P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D6 ships Codex with an API key first and records the ChatGPT login as blockers B-74, B-75 and B-80. The owner asked for both, so the gap is stated plainly. [I]

## How it works

The worker's Codex command already carries `-c` overrides, so the provider table could be passed the same way; project-local files cannot set the base address or providers, and the command-line case was not tested. With a custom provider and no OpenAI auth, Codex sends no ChatGPT credentials; an open bug reports that a 401 can still trigger a refresh of an unrelated local login, which does not apply when no login exists in the sandbox. A ChatGPT access token is refreshed by the control plane about 60 seconds before expiry, keeping the old refresh token if none returns (OpenComputer, P3.3 D3). [S for the settings, G for the rest]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Custom providers take a base address, key variable, Responses format and optional WebSocket flag | config reference [S] |
| With `requires_openai_auth` set, Codex ignores the key variable and uses OpenAI authentication | Authentication page [S] |
| Codex caches ChatGPT credentials in `auth.json` and refreshes them itself | Authentication page [S] |
| Project-local configuration cannot set the base address or providers | config reference [S] |
| An unauthenticated custom provider sends no auth headers | `model-provider/src/auth.rs` [S] |
| OpenComputer has an OpenAI API-key profile only | `profiles/default.json` [S] |
| The ChatGPT upstream for another harness is a different address from the public API | `model-gateway.ts` [S] |

## Limits and unknowns

Not tested: the command-line provider override, WebSocket flag handling, and any ChatGPT-login request through a placeholder. OpenAI's token rotation rule is unconfirmed (P3.3 B-19). OpenAI's terms on stored tokens are unconfirmed (B-74). [G]

## Research recommendation

**Recommendation:** adopt the API-key provider pattern; defer the ChatGPT login behind B-74, B-75 and B-80.
**Considered:** `requires_openai_auth` with real tokens in the sandbox (rejected, G1); a profile on the undocumented upstream (deferred).
**Why / consequences:** Codex works for orgs with an OpenAI key; personal Codex logins wait.
**Do not copy:** the hardcoded OpenAI sign-in client id.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Authentication](https://learn.chatgpt.com/docs/auth) | Login caching, custom provider auth |
| [Config reference](https://learn.chatgpt.com/docs/config-file/config-reference) | Provider keys and limits |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Codex IDE and cloud pages | Not the headless command line |

### See also

[P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D6; [P3.3](../../phase-3/PHASE3_P3.3_CREDENTIALS.md) D3, Q16, B-19, B-21.
