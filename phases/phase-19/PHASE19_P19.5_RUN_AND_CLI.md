# P19.5 Run and CLI: the commands, one run from start to cleanup, and resume

**Status:** draft (pass 8, 2026-12-12). Not reviewed.
**Depends on:** P19.1–P19.4.
**Realizes:** build order step 4 (end to end on the first provider).

## Commands

```
agentbase login                             terms sentence, then the token or API key (P19.4 D2)
agentbase pair <e2b|daytona|instabox>       the provider key (P19.4 D3)
agentbase logout                            delete the model credential (P19.4 D4)
agentbase claude --machine <name> [--model <id>]
agentbase machines destroy <name>           destroy the sandbox at the provider
agentbase machines list                     the store's machines, then any agentbase-* sandbox the store does not know (orphan)
```

## One run

1. Load the store. Refuse with a message naming the missing item if no model credential or no paired provider exists. Sweep stale run dirs and kill their recorded `ssh` pids (P19.1 D4).
2. Take the machine's lock (P19.1 D4). Refuse if another live run holds it.
3. Open `<run dir>/model.sock` (0600) and start the proxy (P19.2).
4. Create the sandbox named `agentbase-<name>` on the provider, or resume it if the store has it. Write its id and provider to the store (D3).
5. Open the tunnel (P19.3) and wait until the forward is up.
6. Start `claude --model <id>` in the sandbox's pty, with `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY=agentbase`. Attach the terminal's stdio to the pty with resize.
7. When Claude Code exits, or `ssh` exits (P19.3 D3): kill `ssh`, close the socket, pause the sandbox, release the lock, clear memory, remove the run dir. If `ssh` ended the session, print the tunnel-down line first. Also on SIGINT and SIGTERM.

## Decisions

- **D1 — Resume.** The sandbox's disk survives a pause. The next `agentbase claude --machine <name>` resumes it and runs `claude --continue`, so the conversation carries on.
- **D2 — Destroy is explicit.** Only `agentbase machines destroy <name>` deletes a sandbox. A run never destroys one.
- **D3 — Machine record.** The store keeps `{name, provider, sandbox_id}` for each machine. Nothing else about a machine is kept on this computer. If the store is lost, `machines list` finds the sandboxes by their `agentbase-` name prefix and they can be destroyed by id; their conversations are lost with them.
- **D6 — Killed runs.** A SIGKILL, crash, OOM or closed laptop skips step 7. The sandbox keeps running and billing until `machines list` shows it or `machines destroy` removes it. The next run for that machine sweeps the stale run dir and takes over the lock (P19.1 D4).
- **D4 — Flags.** `--model` defaults to the config's default model. No other flags are passed to Claude Code.
- **D5 — Terminal bridge.** The pty's output and the terminal's keystrokes are relayed as bytes. No parsing, no event log.

## Tests

- **T6 — tunnel down.** Kill the tunnel's network path during a run, not only `ssh`. Within 15 seconds the run prints the tunnel-down line, pauses the sandbox and exits. No hang.
- **T7 — orphan.** Delete the store, then run `machines list`. The sandbox appears as an orphan and `machines destroy` by id removes it.
- **T5 — end to end.** On the first provider: a fresh run creates the sandbox, a first message gets an answer through the tunnel, exit pauses the sandbox, and the next run resumes it and the conversation continues.

## Open

- **Q1** Which provider first? Recommendation: InstaBox, once B-143 and B-137 pass there.
