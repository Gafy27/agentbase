# Claude Code gateway settings: what to set in the sandbox and what the proxy must forward

**Kind:** module
**Source:** Anthropic documents read 2026-12-02: [Connect Claude Code to an LLM gateway](https://code.claude.com/docs/en/llm-gateway-connect), [LLM gateway overview](https://code.claude.com/docs/en/llm-gateway), [Claude Code gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol), [Authentication](https://code.claude.com/docs/en/authentication).
**Concerns:** the Phase 10 objective: the settings that point Claude Code at the proxy with a placeholder, and the headers the proxy must pass.
**Verdict axis:** live
**Status:** draft

**Question:** Which settings send Claude Code's model traffic to a gateway with a placeholder credential, and what must the gateway forward unchanged?

## Answer in plain language

`ANTHROPIC_BASE_URL` points Claude Code at a gateway. The credential reaches the gateway in a different header depending on the variable: `ANTHROPIC_AUTH_TOKEN` sends a bearer header, `ANTHROPIC_API_KEY` sends `x-api-key`, and a helper command sends both. The gateway holds the real provider credential. A gateway credential replaces the claude.ai login, and the plan's usage limits do not apply to that traffic. If only the base address is set, a saved claude.ai login stays the active credential, and its token travels in `Authorization` together with an OAuth capability in `anthropic-beta`; stripping either fails with 401. [S]

A gateway must forward `anthropic-beta` and `anthropic-version` unchanged and never allowlist beta values, because they change each release. It must relay the stream event by event, including keepalive pings, or Claude Code stalls or trips its idle timeout. It should expose the Messages path and may expose the token-count path. [S]

## Why it matters for this project

The API-key half of [P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D5 is the documented gateway pattern. The subscription half is not: no Anthropic page says what Claude Code sends when `CLAUDE_CODE_OAUTH_TOKEN` holds a placeholder and the base address is not Anthropic's. OpenComputer's code assumes it works (B-72). [I, G]

## How it works

Set the base address to the proxy and one credential variable to the placeholder. Set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` to 1 so version checks and telemetry do not try to leave the machine; fast mode's availability check goes direct to Anthropic and may report "unavailable" without it being reachable. Claude Code adds `x-claude-code-session-id` and agent ids, which the proxy may read for grouping and need not forward. A firewall in front of the gateway can block prompts as markup, so the Messages path needs an exemption from body inspection. [S]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Variable to header mapping for the three credential forms | llm-gateway-connect [S] |
| A gateway credential replaces the plan login; plan limits do not apply | llm-gateway [S] |
| With only a base address set, a saved login stays active | llm-gateway-connect [S] |
| Forward `anthropic-beta`, `anthropic-version`, and `Authorization` when a claude.ai login authenticates | gateway compatibility guide [S] |
| The OAuth capability in `anthropic-beta` is required upstream; stripping it fails with 401 | gateway compatibility guide [S] |
| Buffering stalls Claude Code; stripped pings can trip the idle timeout | gateway compatibility guide [S] |
| Nonessential traffic can be turned off with one variable; fast mode check goes direct | llm-gateway-connect [S] |
| A firewall may block prompts; exempt the Messages path | llm-gateway-connect [S] |

## Limits and unknowns

Not read: Claude Code's own source. Not tested: any behavior of `CLAUDE_CODE_OAUTH_TOKEN` with a non-Anthropic address, placeholder shape rules, or retry on a dropped stream (P10.1 B-72, B-81). [G]

## Research recommendation

**Recommendation:** adopt the documented API-key pattern; adapt OpenComputer's subscription pattern only after a live check against one Claude Code version.
**Considered:** the bearer variable for a subscription token (the docs say it replaces the plan login).
**Why / consequences:** the key path rests on documents; the plan path rests on code that was not run here.
**Do not copy:** stripping or allowlisting `anthropic-beta`.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| [Gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol) | Headers, streaming, startup traffic |
| [Connect guide](https://code.claude.com/docs/en/llm-gateway-connect) | Variables and troubleshooting |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Bedrock, Google Cloud and Foundry gateway pages | Other formats |

### See also

[P10.1](../PHASE10_P10.1_MODEL_PROXY.md) D5, D7; [OpenComputer's model proxy](OPENCOMPUTER_MODELPROXY.md); [Claude subscription terms risk](../../phase-9/indexing/CLAUDE_SUBSCRIPTION_TERMS_RISK.md).
