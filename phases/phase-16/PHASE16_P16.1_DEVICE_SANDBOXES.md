# P16.1 Device sandboxes: an existing computer as a sandbox provider

Status: draft, pass 2 (2026-12-04), simplified from pass 1. Not reviewed.
Extends: [P3.1](../phase-3/) (sandbox driver), [P8.1](../phase-8/PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md) (provider connections). Uses P10.1 (model proxy) as it is.

## Design explained

Every provider is one `Driver` (`src/sandbox/adapter.ts`): create, suspend, resume, destroy, list, exec. Process start, poll and kill are plain shell on top of `exec`. A device is a `Driver` whose `exec` puts a shell command in a Postgres queue instead of calling a provider API. A daemon on the computer dials out, takes the command, runs it with `sh -c`, and posts the result. Worker and daemon never talk directly: the computer is behind NAT and workers are stateless.

The daemon has no logic of its own. Create, destroy and list are shell commands the driver writes (`mkdir`, `rm -rf`, `ls`). The model credential does not move: the harness gets the proxy's address and a placeholder, as on every provider, so the computer needs no `claude login` and never holds a secret.

## Goals

- **G1 —** Register a computer, run one daemon on it, start sessions on it with the same commands as any provider.
- **G2 —** The computer needs no image, no model login and no inbound port, and holds no credential.
- **G3 —** A worker that dies mid-turn, or a daemon that restarts, loses nothing: the harness runs detached, and `poll` is the same as on every provider.
- **G4 —** An offline computer fails the turn with a clear reason, and nothing starts elsewhere.

## Decisions

### D1 — `device` is a provider, a device is a connection

Add `"device"` to `PROVIDERS` and a `SANDBOX_RULES.device` with no size (a spec that sets cpu or memory is refused). A connection is one computer; its name is the device's name. Connection resolution, `--sandbox`, the default provider and named sandboxes work unchanged. Devices are org-wide, like every connection.

### D2 — Registering returns a token once

`POST /providers {provider: "device", name}` takes no key. The API makes a random token and stores its hash in a `devices` row (`id`, `org_id`, `name`, `token_hash`, `last_seen_at`). The connection's sealed key is the device id, so `sandboxFor` finds the device unchanged. The token is returned once and never listed. Owner or admin only, as for any provider. Removing the connection deletes the device and its commands. To rotate, remove and add.

### D3 — The daemon: two routes, no logic

`agentbase daemon --token <token>` (or `AGENTBASE_DEVICE_TOKEN`) loops:

- `POST /device/poll` — held open up to a configured time; returns `{id, command}` or 204; sets `last_seen_at`.
- `POST /device/result` — `{id, exit, stdout}`.

Both bodies are zod-parsed. The token is valid on these two routes only and acts on its own device.

### D4 — The queue and the driver

One table, `device_commands`: `id`, `device_id`, `command`, `state` (`queued`, `running`, `done`), `exit`, `stdout`. `poll` claims the oldest queued row with `FOR UPDATE SKIP LOCKED`.

| Driver call | Command the driver writes |
|---|---|
| `exec(id, cmd)` | `cd "$HOME/.agentbase/machines/<id>" && HOME="$PWD" sh -c <cmd>` under `umask 077` |
| `create(spec, tag)` | `mkdir -p` that folder; the tag is the id |
| `list()` | `ls` of `~/.agentbase/machines` |
| `destroy(id)` | kill that machine's processes, then `rm -rf` the folder |
| `suspend`, `resume` | nothing: files persist |

The worker inserts the row and polls it until `done`, then deletes it. A non-zero exit throws, as on every provider. A command not done within a configured timeout throws `DeviceOfflineError` and its row is deleted. Nothing is re-queued: the next `poll` of the turn re-reads the process state from the machine folder.

Because `HOME` is the machine folder, the harness's Claude config, git config and `gh` login live there and not in the owner's home. The `start` log files are created owner-only by the umask.

### D5 — Offline ends the turn, and the session stays usable

`turn.ts` catches `DeviceOfflineError` next to `SandboxGoneError` (line 220) and emits `turn_failed` with `device <name> is offline`. It ends the message `failed` but the session `idle` (`end("failed", "idle")`), not `failed`: a `failed` session is in the server's `ENDED` list and closes the event stream, and the machine folder is intact, so a person can send another message once the computer is back. Without this catch the error escapes, the lease expires and another worker retries forever. This is the only change to the turn loop.

### D6 — The harness must already be on the computer

There is no image and no install. If `claude` or `codex` is not on `PATH`, the harness's own "command not found" fails the turn. The README lists what the computer needs.

### D7 — Build slices

1. `device` in `PROVIDERS` and `SANDBOX_RULES`; the two tables; the registration route; tests (token shown once, hash stored).
2. The driver and queue behind a fake daemon in tests; `DeviceOfflineError` and its catch in `turn.ts`.
3. `/device/poll`, `/device/result`, `agentbase daemon`, and a test that runs a whole turn through a real daemon process; CLI `provider add device --name <n>` printing the token once and the command to run; README.

## Security and trust

- **L1 —** The computer holds placeholders and the proxy address, never the subscription token, an API key or a connector credential.
- **L2 —** A device token is stored as a hash, shown once, and scoped to one device in one org on two routes.
- **L3 —** This is not isolation. The harness runs as the daemon's user with that user's files and network. The machine folder and `HOME` separate config, not file access. The README says so and recommends a dedicated OS user for the daemon.
- **L4 —** Command output is untrusted and parsed with the same zod schemas as any provider's.

## Later

- A container per session on the device.
- Windows (WSL) and macOS portability of `setsid`, `base64 -w0` and `ps` in the adapter.
- A websocket instead of long poll.

## Changelog

| Pass | Date | Change |
|------|------|--------|
| 1 | 2026-12-04 | First draft. |
| 2 | 2026-12-04 | Simplified (owner request): daemon runs plain shell, so the `op` enum, `info`, harness version check and pin comparison are gone. Removed the lease re-queue, notify and sweep, the stdout cap, the no-op `resume` check, and the second offline rule. Open points closed: org-wide devices, parallel turns with no cap, offline leaves the session `idle`. G1–G5 and L1–L6 folded into G1–G4 and L1–L4; D8 folded into the design text. |
