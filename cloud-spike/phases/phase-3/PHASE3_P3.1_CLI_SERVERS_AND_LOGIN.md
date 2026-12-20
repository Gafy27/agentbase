# P3.1 CLI: servers and login

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §8, §9, [P1.2](../phase-1/PHASE1_P1.2_TOKENS_AND_SCOPES.md), [P2.4](../phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md).

## What is wrong today

`settings()` in `src/cli/config.ts` builds `http://<host>:<port>` from `config.json`. The CLI cannot reach another server,
and its 401 message tells the user to restart `agentbase serve`, which is wrong for the cloud.

## What we build

- `servers.json` in the data directory, mode 0600. It has one `current` server and a map of servers. `local` always exists
  and reads its token from `config.json`, so a local install needs no new file.
- Server for a command: `AGENTBASE_URL` with `AGENTBASE_TOKEN`, else `--server NAME`, else `current`.
  `AGENTBASE_URL` without `AGENTBASE_TOKEN` is an error. Environment values are never written to a file.
- Any non-loopback URL must be `https`. No cloud URL is compiled in.
- `agentbase server add|use|list|remove NAME [URL]`.
- `agentbase login` with no argument: PKCE on `127.0.0.1` on a free port, opens the browser (`--no-browser` prints the URL
  only), stores the pair, gives up after 5 minutes. On `local` it says no sign-in is needed.
- A session past `expires_at` is refreshed before the call, and the new pair is written back.
- `agentbase logout`, and `agentbase tokens create|list|revoke`. `create` defaults to `machines:read,sessions:write`. `admin` must be named.
- `agentbase login claude|codex|grok` is unchanged.

## Done when

- With no `servers.json`, the existing CLI tests pass unchanged.
- `server add cloud <staging>`, `server use cloud`, `login`, then `machines list` lists the cloud's machines.
- `tokens create --scopes machines:read` lists machines and gets 403 on `machines create`.
- `agentbase login claude` stores a Claude login on either server.
- `agentbase server add x http://example.com` is refused.
- `agentbase logout` makes the stored token 401 and removes it from `servers.json`.
