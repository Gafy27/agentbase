# Phase 3 research index

Status: **draft** (2026-12-01). Research only; nothing here is a design decision.

**Objective:** know what each sandbox provider and harness offers headless, and how credentials reach the harness, so the adapters rest on documented behavior.

**Exit criteria:** an agent can name each provider's create, exec, pause and tagging features, each harness's headless and resume options, and each credential path and its terms, with a source for each.

**Locked defaults** (2026-12-01, owner, t469u–t485u): harness inside the sandbox; one prebuilt base image; providers E2B, Daytona and InstaBox; harnesses Claude Code and Codex; no login inside the sandbox; API keys or a one-time subscription login.

**Open research:** P3.1 B-8, B-9, B-24–B-26; P3.2 B-10–B-12; P3.3 B-13, B-17–B-23.

**Entrypoints and reading order:** providers, then harnesses, then credentials.

**Research order:** official docs on the live web; no checkouts.

| Note | Question | Status |
|------|----------|--------|
| [`SANDBOX_PROVIDERS.md`](SANDBOX_PROVIDERS.md) | Does each provider offer what the minimal adapter needs? | **draft** (2026-12-01) |
| [`HARNESS_HEADLESS.md`](HARNESS_HEADLESS.md) | How does each harness run one message unattended, stream events, resume and read credentials? | **draft** (2026-12-01) |
| [`CREDENTIALS_AND_LOGINS.md`](CREDENTIALS_AND_LOGINS.md) | How can a harness start authenticated, and do the vendors allow stored plan credentials? | **draft** (2026-12-01) |
