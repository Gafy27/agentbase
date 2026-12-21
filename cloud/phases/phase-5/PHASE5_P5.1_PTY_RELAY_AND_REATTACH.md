# P5.1 Pty relay and reattach

Status: implemented (2026-12-20). The staging checks under Done when have not run yet.
Depends on: [SPEC](../../SPEC.md) §7, [P2.1](../phase-2/PHASE2_P2.1_ROUTES_AND_ADAPTERS.md), [P2.4](../phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md).

## What is wrong today

`agentbase claude <machine>` connects to `/agent-session/terminal` on the Node server. That upgrades with `ws`
(`src/session/terminal.ts`) and relays the provider's pty. Nothing on the Worker handles that upgrade.

## What we build

- The same URL and messages as the local server. The CLI changes only its scheme to `wss`.
- The Worker authenticates the upgrade (`sessions:write`) and forwards it to the User object. The object accepts the client
  socket as a hibernatable WebSocket, tagged with the session id.
- The object opens the provider's pty through the driver's `PtyHandle`, and relays bytes both ways and resizes.
- When the client socket closes, the object keeps the pty for 60 seconds, then closes it. tmux keeps the session.
- The CLI reconnects with backoff (1, 2, 4 and 8 seconds, then every 10 seconds for 5 minutes). A reconnect within 60 seconds
  gets the same pty. A later one opens a new pty that runs `tmux attach`. On reattach the CLI sends a resize to force a redraw.
- A sandbox paused while detached is resumed before attaching.

An open terminal keeps the object awake. That is accepted. The per-user limit is set in 6.2.

## Rules

1. Reattach needs the same user and session id. Another user's session id returns 404.
2. Two clients on one session are allowed, as tmux allows it.

## Done when

- `agentbase claude m` against staging opens Claude Code on E2B. Typing, resizing and Ctrl-C work.
- `yes | head -c 50M` arrives whole, and the object stays within its memory limit.
- A 20-second network drop returns to the same screen, with the process still running.
- A 10-minute drop, then `agentbase claude m --resume <session>`, returns to the same tmux session.
