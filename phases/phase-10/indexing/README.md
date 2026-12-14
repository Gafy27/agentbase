# Phase 10 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know how OpenComputer's model proxy keeps credentials out of the sandbox, what Claude Code and Codex document about gateways and custom providers, what the edge does to long model streams, and what the agentbase code does today, so [P10.1](../PHASE10_P10.1_MODEL_PROXY.md) rests on checked facts and states what is still unverified.

**Exit criteria:** an agent can say, with a source, which settings point Claude Code and Codex at a proxy with a placeholder; what the proxy must forward and must not change; which part of OpenComputer's design transfers to remote sandboxes and which does not; where the proxy can run behind Rift's tunnel; and which routes (a Claude subscription token, a ChatGPT login) have no source that verifies them.

**Locked defaults** (2026-12-02, owner, t513u and t515u): build the model proxy first, before the P9.1 slices and before the P5.1 rules for personal logins in shared sandboxes; write a phase for it. Design only, as a draft, with no code.

**Open research:** P10.1 B-72–B-81.

**Entrypoints and reading order:** the code state, then OpenComputer's proxy, then the Claude Code settings, then Codex, then the edge. The terms question stays in the Phase 9 note [Claude subscription terms risk](../../phase-9/indexing/CLAUDE_SUBSCRIPTION_TERMS_RISK.md), read before D11.

**Research order:** the agentbase repository on GitHub `Gafy27/agentbase`, branch `main`, HEAD 4fedbf1, read-only after a fetch that found no newer commit; the OpenComputer source at commit `5b536c9`, read-only; then Anthropic, OpenAI and Cloudflare public documents read on the live web 2026-12-02. No account was created, no key was used, nothing was run against a provider, and no paid API was called.

| Note | Question | Status |
|------|----------|--------|
| [`CURRENT_CODE_STATE.md`](CURRENT_CODE_STATE.md) | How does a model credential reach a harness today, and what would change? | **draft** (2026-12-02) |
| [`OPENCOMPUTER_MODELPROXY.md`](OPENCOMPUTER_MODELPROXY.md) | How does `oc-modelproxy` keep the credential out of the sandbox, and what transfers to remote sandboxes? | **draft** (2026-12-02) |
| [`CLAUDE_CODE_GATEWAY_SETTINGS.md`](CLAUDE_CODE_GATEWAY_SETTINGS.md) | Which settings point Claude Code at a gateway with a placeholder, and what must the gateway forward? | **draft** (2026-12-02) |
| [`CODEX_PROVIDER_AND_CHATGPT_LOGIN.md`](CODEX_PROVIDER_AND_CHATGPT_LOGIN.md) | How can Codex use a proxy with a placeholder, and does a ChatGPT login work that way? | **draft** (2026-12-02) |
| [`PROXY_EDGE_AND_PLACEMENT.md`](PROXY_EDGE_AND_PLACEMENT.md) | Where can the proxy run behind Rift's tunnel, and what do the edge's limits do to model streams? | **draft** (2026-12-02) |
