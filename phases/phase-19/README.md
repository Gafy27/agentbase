# Phase 19 — `agentbase claude`: Claude Code in a sandbox, the credential stays on this computer

**Status:** draft (pass 8, 2026-12-12). Not reviewed. Input: [agentbase-two-tiers-v2.md](agentbase-two-tiers-v2.md), which constrains this phase only through its credential rule.

**Objective:** `agentbase claude --machine <name>` creates or resumes a sandbox on the user's own provider account (E2B, Daytona or InstaBox, whichever passes its gate first) and runs Claude Code's terminal UI there. The model credential never enters the sandbox. The sandbox gets a constant label, and its model calls reach this computer only through an SSH tunnel that this process opens for the run.

## Design

One command is one process on the user's computer. It owns the credential, the proxy and the tunnel. The sandbox holds nothing.

```
agentbase claude --machine dev   (one process, on the user's computer)
  store ──► credential + provider key in memory
  proxy ──► unix socket <run dir>/model.sock (0600)
  tunnel ─► ssh -R 127.0.0.1:<port>:<socket>  ──►  sandbox loopback
  pty ────► claude in the sandbox, terminal attached
sandbox: ANTHROPIC_BASE_URL=http://127.0.0.1:<port>, ANTHROPIC_API_KEY=agentbase
```

## Units

| Unit | Decides |
|------|---------|
| [P19.1 Process and layout](PHASE19_P19.1_PROCESS_AND_LAYOUT.md) | One process, no daemon; the module layout; zod at every boundary; platforms. |
| [P19.2 Proxy](PHASE19_P19.2_PROXY.md) | The socket; label stripping; auth-header swap; the fixed upstream; the limit; the three no-credential tests. |
| [P19.3 Tunnel and sandbox](PHASE19_P19.3_TUNNEL_AND_SANDBOX.md) | The SSH reverse tunnel; the provider adapter; the image; fail-closed; the provider gates. |
| [P19.4 Custody](PHASE19_P19.4_CUSTODY.md) | The 0600 store; login, pair and logout; the terms sentence and security paragraph. |
| [P19.5 Run and CLI](PHASE19_P19.5_RUN_AND_CLI.md) | The commands; the run from start to cleanup; resume with `--continue`; the terminal bridge. |

## Build order

1. P19.2 proxy, with its tests against a fake upstream. Then one week of recorded sessions in recording mode, which freezes the path allowlist (P19.2 D1a).
2. P19.3 tunnel and one provider's adapter: B-143, B-137, B-145, then T4.
3. P19.4 custody: store, login, pair, logout. B-134.
4. P19.5 end to end on the first provider. Then the second and third providers, on the same tests.

## Blockers

- **B-143** Does each provider's sshd accept `-R` to the sandbox's loopback, with the certificate `sshCert` returns? A provider that refuses is not offered. Gates step 2.
- **B-137** Does each provider's SDK give a pty with resize, and can it pause and resume a sandbox with its disk? A provider without it is not offered. Gates step 2.
- **B-145** Does the pinned Claude Code start its UI with `ANTHROPIC_API_KEY` set, against a custom base URL, without asking to approve the key? Gates step 2.
- **B-134** Does `claude setup-token` print a copyable token on Linux and macOS? Gates step 3.

## Open

- **Q1** Which provider first? Recommendation: InstaBox, once B-143 and B-137 pass there. Then E2B and Daytona, each on the same gate.
- **Q2** Default requests-per-minute cap? Recommendation: measured from single-user use, well under the Max plan's published limits.
- **Q3** Does the sandbox need its own egress allowlist? Recommendation: only if the provider enforces one cheaply. The credential rule does not depend on it.

## Later

Each is its own phase, designed when it starts:

- Desktop app and tray supervisor.
- Cloud tier (a machine per customer), sharing, GitHub, bots and memory, headless turns, Codex, key rotation.
- Sessions that keep running while this computer is asleep. Not in v1: the tunnel belongs to this process.
