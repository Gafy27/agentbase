# P19.4 Custody: one 0600 store, and the words the user sees

**Status:** draft (pass 8, 2026-12-12). Not reviewed.
**Realizes:** build order step 3; the terms sentence and security paragraph for the connect screen and the security page.

## Design

Everything secret is in one file on this computer, read only by the agentbase process when a run starts.

## Invariants

- **C1** The credential and the provider keys are in memory only during a run, and in the store file. Never in argv, the environment, a log, or the sandbox.
- **C2** The store lives in `~/.config/agentbase/`. That path is not synced by iCloud Drive, and it is not synced by Dropbox or Google Drive unless the user puts `~/.config` in one of them. agentbase does not detect sync folders; it documents where the store is.
- **C3** No command prints a secret. `status` shows names, kinds and when each was added.

## Decisions

- **D1 — Store.** One JSON file, `~/.config/agentbase/store.json`, mode 0600, parsed by zod on load. Items: `{type: "model", kind, secret, added_at}` where `kind` is `claude-subscription` or `anthropic-api-key`; and `{type: "provider", name, secret, added_at}` where `name` is `e2b`, `daytona` or `instabox`. No OS keychain in v1.
- **D2 — Login.** `agentbase login` shows the terms sentence, the user confirms, then pastes the token from `claude setup-token` or an API key at a no-echo prompt. The token is written to the store.
- **D3 — Pair.** `agentbase pair <provider>` pastes the provider key at a no-echo prompt and writes it to the store.
- **D4 — Logout.** `agentbase logout` deletes the model credential from the store and shows the message below. It does not stop sessions in progress; the next model call fails.

## Messages

Terms sentence, before a subscription token is stored:

> Anthropic's terms limit Claude subscription tokens to Claude Code and Claude.ai. agentbase spends yours only through the real Claude Code CLI, but your account is the one at risk if Anthropic disagrees. Use an Anthropic API key instead if you need a terms-clean setup.

Logout:

> Removed from this computer. This does not revoke it at Anthropic: to do that, sign out of Claude Code sessions at claude.ai.

Security paragraph, for the README and `login --help`:

> Your Claude credential stays on this computer, in agentbase's store, and is read only by the agentbase process that runs your session. We never receive it, and we run no server that could. Sandboxes get no key: their calls reach this computer only through an SSH connection that exists while your session runs. If this computer is compromised, the attacker reaches your credential and your sessions, and nothing of anyone else's.

## Blockers

- **B-134** Does `claude setup-token` print a copyable token on Linux and macOS? Gates D2.
