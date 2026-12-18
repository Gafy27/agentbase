# Prompt: T3 Code idle relay module (TypeScript)

Implement a module in agentbase that sits between T3 Code (desktop) and the T3 server on a sandbox, so T3 Code does not keep the sandbox awake. Use TypeScript, Node, and zod, as the rest of `src/` does.

## Why

T3 Code holds a WebSocket open to the sandbox's public port. The sandbox provider counts that connection as activity, so the sandbox never auto-pauses. The module holds the upstream connection only while the user is active, and releases it when idle.

Reference (read, do not copy blindly): `/home/gaby/bitbucket/agentbase/inspo/instaADE/src-tauri/src/t3proxy/` and `docs/ades.md` "Local proxy".

## What to build

A module `src/ades/t3/relay/` with a small public API:

- `startRelay(options)` returns a handle with `close()`. It listens on `127.0.0.1` at a port given by the caller.
- One relay per sandbox. A `RelayHub` (or equivalent) maps sandbox id to port and starts or stops relays.

Behavior:

1. **Local server.** Serve the T3 pairing endpoints T3 Code calls on the relay port: `/.well-known/t3/environment`, `/oauth/token`, `/api/auth/session`, `/api/auth/websocket-ticket`, and `/ws`. Forward everything else to the sandbox unchanged. Issue T3 Code its own tokens, and never pass the sandbox's token to T3 Code.
2. **Upstream auth.** Pair with the sandbox T3 using `t3 auth pairing create` run through the sandbox exec call. Trade the code at `/oauth/token` for a DPoP token. Generate one P-256 key per sandbox and keep key and token in the OS keychain or the agentbase store. Renew before expiry, only while the relay holds the sandbox awake. Every request and WebSocket upgrade gets a fresh DPoP proof (`htm`, `htu`, `iat`, `jti`, `ath`). Never log tokens or keys.
3. **Hold while active.** While T3 Code is connected and the user acted within the idle window, hold one upstream WebSocket per downstream WebSocket. Pass frames both ways. Ping upstream every few seconds, and treat long silence as dead.
4. **Release when idle.** After the idle window with no user action and no agent working, close all upstream sockets. Keep the downstream sockets open. Do not call `resume` or any call that wakes the sandbox.
5. **Wake on action.** On the next user action, call the driver's `resume`, reopen upstream, and close the downstream socket after in-flight calls finish, so T3 Code reconnects and resyncs.
6. **Pass the sleep signal through.** Do not send anything upstream that counts as activity while idle (polling, heartbeats, probes) unless the user asked for it.

Out of scope for this first version: replaying recorded state while the sandbox sleeps. Show a clear "Sandbox offline" error instead. Add a TODO-free note in the module doc that this is deliberately absent.

## Config

Add everything tunable to the existing `ades.t3` zod schema in `src/config.ts`, with defaults:

- `relay.enabled` (boolean, default true)
- `relay.portBase` (default 37800); each sandbox gets its own port, and a port is never reused, even after the sandbox is deleted
- `relay.idleMs` (default 90000)
- `relay.pingMs`, `relay.silenceMs`
- `relay.testedVersions` (array of T3 versions; default `["0.1.13"]`); the relay is used only for these unless `relay.enabled` is set to `any`

Read every number from config. No literal timeouts, ports, or versions in the code.

## Integration

- `src/ades/t3/index.ts`: when the relay is on for this T3 version, pair T3 Code with `http://127.0.0.1:<port>` instead of the sandbox's public URL. Keep the public-URL path when the relay is off.
- The sandbox driver (`src/sandbox/instabox/driver.ts`) already has `suspend` and `resume`. Use them. Do not add new driver methods unless you must.
- Expose the relay through the existing local server (`src/api/`) only if needed. Keep the relay internal otherwise.

## Rules

- TypeScript strict. Validate every external input with zod (HTTP bodies, the pairing output, config).
- Keep the module small. Prefer a few plain functions over classes unless state needs an owner.
- No hardcoded values. Every number, path, and version comes from config or a named constant that is derived from config.
- Delete code you do not need. Do not leave commented-out code, unused exports, unused parameters, placeholder branches, or dead flags. Remove anything you wrote and then stopped using before you finish.
- Do not edit the InstaADE tree under `inspo/`.
- Add tests next to the module (`*.test.ts`) for: idle release closes upstream and keeps downstream, the first action after release reopens upstream, the port map never reuses a port, and a rejected pairing output fails validation.
- Run the existing test and type-check scripts from `package.json` and make them pass.

## Done when

- `startRelay` works end to end against a fake T3 server in tests.
- Config defaults are the only source of the numbers above.
- No dead code, unused exports, or commented-out code remains in `src/ades/t3/relay/` or the lines you changed in `src/ades/t3/index.ts` and `src/config.ts`.
- Your final message lists the files you changed and anything you were unable to verify against a real T3 0.1.13 sandbox.
