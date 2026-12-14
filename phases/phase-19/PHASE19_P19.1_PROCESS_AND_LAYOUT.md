# P19.1 Process and layout: one process, no daemon

**Status:** draft (pass 8, 2026-12-12). Not reviewed.
**Realizes:** the process model and layout for the whole phase. Build order step 1 (the project skeleton).

## Design

`agentbase claude` is the only long-running thing, and it lives for one run. It holds the credential in memory, serves the proxy, runs the tunnel and bridges the terminal. Nothing outlives a run except the store file (P19.4) and the sandboxes at the provider (P19.3).

## Invariants

- **L1** No engine, second process, database, local API, CLI token or attach protocol exists in v1.
- **L2** The process opens no inbound port. Its socket is unix, mode 0600, in a fresh 0700 run dir.
- **L3** Best effort: a clean exit leaves nothing on this computer except the store and the machine's name, provider and sandbox id. A SIGKILL, crash, OOM or closed laptop can leave a stale run dir and a live sandbox; the next start sweeps stale run dirs (D4), and `machines list` finds orphaned sandboxes (P19.5).

## Decisions

- **D1 — One process.** The run is the process. Killing it ends the session: the tunnel dies with it (P19.3), and the socket closes with it (P19.2).
- **D2 — Zod at every boundary.** Config, store and CLI arguments are parsed by zod on load. Every default lives in the config schema; no literal host, port, model id, provider endpoint or limit appears anywhere else.
- **D3 — Platforms.** Linux and macOS. Windows later.
- **D4 — Stale state.** On start, the process removes run dirs whose recorded owner pid is dead, and kills any `ssh` pid recorded in them. Each machine has a lock file, `<config dir>/locks/<name>.lock`, holding the owner pid. A run takes the lock with an exclusive create and refuses if a live pid holds it; a lock whose pid is dead is taken over. Two runs cannot pause and resume the same sandbox.

## Layout

```
src/
  cli.ts           login, logout, pair, claude, machines
  config.ts        zod config schema and every default
  store.ts         the 0600 store file (P19.4)
  lock.ts          per-machine lock file and stale run-dir sweep (D4)
  proxy.ts         the socket server (P19.2)
  tunnel.ts        ephemeral key, sshCert, ssh -R, watch, kill (P19.3)
  run.ts           one run: socket dir, create or resume, pty bridge, pause, cleanup (P19.5)
  providers/       one file per provider adapter (P19.3)
image/
  <provider>/      one recipe per provider (P19.3)
```
