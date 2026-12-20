# P3.2 Desktop server setting

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §9, [P3.1](PHASE3_P3.1_CLI_SERVERS_AND_LOGIN.md).

## What is wrong today

`apps/desktop/src-tauri/src/config.rs` reads `host`, `port` and `token` from `config.json`, defaulting to `127.0.0.1:3000`.
It cannot reach any other server.

## What we build

- The Rust shell reads `servers.json` the way the CLI does, and the app shows which server it is on.
- Sign-in opens the browser and returns through `agentbase://auth/callback` (Tauri's deep-link plugin). Add that redirect
  to WorkOS before this lands.
- The token stays in the Rust shell. The webview receives `ConnectionInfo` only.
- Switching servers reloads the machine list and closes any open terminal.
- A cloud server with no session shows "Sign in", not an error.
- The shell refreshes the session itself and writes the pair back, under the same file lock the CLI uses.
- Without `servers.json`, the app behaves as it does today.

## Done when

- After sign-in, the app lists machines from staging. After switching back, it lists the local server's machines.
- The webview's devtools show no token in any IPC payload.
- The CLI and the desktop, both signed in to staging, keep working after one of them refreshes.
