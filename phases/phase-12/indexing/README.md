# Phase 12 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know what the built model proxy offers a general gateway, how a GitHub App mints repository-scoped tokens and how a person connects an installation from a command line, how git and the GitHub command line can reach GitHub through a proxy, and how Firecrawl's API, key and clients take a custom address, so [P12.1](../PHASE12_P12.1_CONNECTOR_PROXY.md) rests on checked facts and states what is unverified.

**Exit criteria:** an agent can say, with a source, which part of the built proxy a connector gateway reuses; how long a GitHub installation token lives and how it is limited; why the connect flow avoids the setup redirect; which settings point git, the GitHub command line and Firecrawl's clients at a proxy; and which of those paths no source verifies end to end.

**Locked defaults** (2026-12-02, owner, t518u): the first two connectors are GitHub and Firecrawl, built on the P10.1 proxy pattern. Design only, as a draft, with no code.

**Open research:** P12.1 B-82–B-94.

**Entrypoints and reading order:** the code state, then GitHub tokens, then git and the command line, then Firecrawl. The Phase 9 note [Hoplite's subscription model](../../phase-9/indexing/HOPLITE_SUBSCRIPTION_MODEL.md) holds the GitHub precedent.

**Research order:** the agentbase repository `Gafy27/agentbase`, branch `main`, HEAD 62848fd, read-only; then GitHub, git, Firecrawl, Codex and Claude Code public documents and the public sources of the GitHub command line and Firecrawl's clients, read on the live web 2026-12-02. No account was created, no app was registered, no key or token was used, nothing was run against GitHub or Firecrawl, and no paid API was called.

| Note | Question | Status |
|------|----------|--------|
| [`CURRENT_CODE_STATE.md`](CURRENT_CODE_STATE.md) | What did P10.1 build, and what can connectors reuse? | **draft** (2026-12-02) |
| [`GITHUB_APP_TOKENS_AND_SCOPES.md`](GITHUB_APP_TOKENS_AND_SCOPES.md) | How does an app get a repository-scoped token, how long does it last, and how does a person connect from a command line? | **draft** (2026-12-02) |
| [`GIT_AND_GH_THROUGH_A_PROXY.md`](GIT_AND_GH_THROUGH_A_PROXY.md) | How can git and the GitHub command line reach GitHub through a proxy that swaps in a token? | **draft** (2026-12-02) |
| [`FIRECRAWL_API_AUTH_AND_BASE_URL.md`](FIRECRAWL_API_AUTH_AND_BASE_URL.md) | What address and header does Firecrawl use, and can its clients be pointed at a proxy? | **draft** (2026-12-02) |
