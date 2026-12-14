# P19.3 Tunnel and sandbox: an SSH reverse tunnel per run, and one adapter per provider

**Status:** draft (pass 8, 2026-12-12). Not reviewed.
**Depends on:** P19.2 (the socket), P19.4 (the provider key).
**Realizes:** build order step 2.

## Design

Each run opens one SSH reverse tunnel from this process to the sandbox. The sandbox's loopback port is forwarded to this run's socket. The tunnel is the only route from the sandbox to the model, and it exists only while the run does.

```
run: ephemeral Ed25519 key (memory) ──► provider sshCert(publicKey) (short-lived)
run: ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=5 -o ServerAliveCountMax=2 -o TCPKeepAlive=yes -R 127.0.0.1:<port>:<run dir>/model.sock <sandbox>
     known-hosts: the provider's host CA only; explicit minimal environment
sandbox: claude, ANTHROPIC_BASE_URL=http://127.0.0.1:<port>
```

## Providers

| Provider | Control (create, pause, resume, destroy, list) | Terminal | Model path (`-R`) | Status |
|---|---|---|---|---|
| InstaBox | `src/sandbox/instabox.ts` | no pty in the SDK (0.11.0): run `ssh -t` | `sshCredentials` returns a cert; `-R` unverified | gate: B-143 |
| E2B | `src/sandbox/e2b.ts` (provider `providers/e2b.ts`) | `sandbox.pty` | no SSH (E2B has none for sandboxes). Relay runs as a streamed command over E2B's API connection (S3); no `-R` | gate: B-143 replaced by B-146 (E2B only) |
| Daytona | `src/sandbox/daytona.ts` | `process.createPty` | no SSH in the driver; unverified | gate: B-143 |
| Freestyle | `src/sandbox/freestyle.ts` | `vm.pty` | beta SSH gateway; the SDK uses only `-L`, so `-R` unverified | gate: B-143 |

Boat (boat.dev) is not a provider here: it has no SDK or driver in the repo, and it is a design reference only.

## Invariants

- **S1** The sandbox holds no secret. The provider key and the SSH key never leave this process. Nothing about the sandbox's config is secret.
- **S2** The tunnel belongs to one run. Killing it is revocation.
- **S3** Traffic runs outbound from this process. For SSH providers (InstaBox) it runs over SSH, encrypted end to end to the sandbox. For E2B it runs as a streamed command (stdin and stdout) over E2B's API connection, encrypted by TLS to E2B; it is not end to end to the sandbox. This route was accepted by the owner, and E2B is the only provider that uses it. The frame format (`relay/frame.ts`) is the same on both routes.
- **S4** A tunnel drop fails the model call closed. No other route exists, so nothing falls back to one.

## Decisions

- **D1 — Provider adapter.** Each provider is one file with: `create(name)`, `resume(id)`, `pause(id)`, `destroy(id)`, `list()` (every sandbox the account holds, with its name), `upload`, `exec`, and `open(id, input)`. `open` returns a session: `ready()`, `exited`, `close()`, and `terminal(command, io)`. The session carries the relay's channel and the terminal. InstaBox's session is the SSH tunnel (`sshCert`, then `ssh -R` for the channel, `ssh -t` for the terminal). E2B's session is the relay as a streamed command with stdin open and base64 lines on stdout (`relay/sandbox.ts` with `lines`), and E2B's pty for the terminal. `relay/frame.ts` is the same on both. A provider that lacks one of these, or fails its gate, is not offered. A provider that lacks one of them, or fails B-143 or B-137, is not offered. Sandboxes are created as `agentbase-<name>`, so `list()` can find them by prefix.
- **D2 — Image.** One recipe per provider: Claude Code pinned to a version, a non-root user, `DISABLE_AUTOUPDATER=1`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. Nothing in it is secret.
- **D3 — Tunnel lifecycle.** The run opens the tunnel after the socket exists and waits until the forward is up before starting Claude Code. Keepalives (`ServerAliveInterval=5`, `ServerAliveCountMax=2`, `TCPKeepAlive=yes`) make a silently dead connection exit `ssh` within about 15 seconds, so a hang becomes a failure. When `ssh` exits, the run ends the session: it kills the pty, prints the one-line message below on its own stdout, and pauses the sandbox (P19.5 step 6). It does not reopen the tunnel.
  > tunnel down, session ended, run `agentbase claude --machine X` to resume

  The message names the real machine.
- **D4 — Keys.** The ephemeral SSH key lives in memory only and is never written to disk.
- **D6 — Freestyle.** Three rules beyond D1–D5:
  - The SSH identity token goes in a 0600 ssh config file for the run, never in argv, where `ps` shows it. The SDK's own CLI puts it in argv; this design does not copy that.
  - The VM firewall is deny-all. The sandbox's only route to the model is the tunnel, so it needs no public egress. The current driver allows all public egress; this changes it.
  - The identity token is minted per run and revoked on unbind, the same as the SSH key (S2).
- **D5 — Orphans.** `list()` runs on `agentbase machines list` (P19.5). A sandbox named `agentbase-*` that the store does not know is shown as an orphan with its cost-bearing state and can be destroyed by id. Nothing is destroyed automatically.

## Tests

- **T4 — fail closed.** Kill `ssh` during a run. The next model call fails; it does not reach any other route.

## Blockers

- **B-143** Does each provider's sshd accept `-R` to the sandbox's loopback, with the certificate `sshCert` returns? A provider that refuses is not offered.
- **B-137** Does each provider give a terminal with resize (its SDK pty, or `ssh -t` for InstaBox), and can it pause and resume a sandbox with its disk? A provider without it is not offered.
- **B-146** (E2B only) Does a streamed command in the sandbox carry the relay frames intact in both directions, and does its pty end the session when claude exits? E2B has no SSH, so B-143 does not apply to it. A failure means E2B is not offered.
- **B-145** Does the pinned Claude Code start its UI with `ANTHROPIC_API_KEY` set, against a custom base URL, without asking to approve the key? If it asks, preset the approval in the image.
