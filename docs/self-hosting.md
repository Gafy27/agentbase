# Self-hosting and operations

agentbase is self-hosted by design: there is no hosted service. Your provider keys, agent logins and tokens stay in
your data directory and go only to your sandboxes and to the providers you configured.

## What runs where

| Component | Where | Talks to |
|---|---|---|
| `agentbase serve` (API + gateway) | Your computer | Sandbox provider APIs (outbound HTTPS), sandboxes, connector upstreams |
| CLI, ACP adapter, desktop app | Your computer | The API on `127.0.0.1` |
| Sandboxes | Your provider accounts | Model APIs (with your login), git forges, the gateway (if exposed) |

The server needs outbound HTTPS to the providers you use and to `api.github.com` and similar only if the agents use them.
It needs no inbound access unless you expose the gateway or run devices on other computers.

## The data directory

`$AGENTBASE_HOME`, or `~/.agentbase`:

| Path | Contents | Sensitivity |
|---|---|---|
| `config.json` | API token, sealing key, settings | **Secret.** Mode 0600 is enforced. |
| `agentbase.db` (+ `-wal`, `-shm`) | Machines, sealed secrets, sessions, events | Sealed secrets are unreadable without `sealKey`; session events may contain code and agent output. |
| `logs/` | ACP adapter logs, `acp-<machine>.log` | May contain prompts and paths. |
| `ade/` | Lock and run files of the ADE launchers | Low. |

## Backups

Back up `config.json` and `agentbase.db` **together**. The database without the matching `sealKey` is useless for
secrets; `config.json` alone holds no data.

```bash
# consistent copy while the server runs
sqlite3 ~/.agentbase/agentbase.db ".backup '/backups/agentbase.db'"
install -m 600 ~/.agentbase/config.json /backups/config.json
```

Store the backup as you would an SSH private key. To restore, put both files back in an empty data directory and start
the server.

## Rotating secrets

| Secret | How to rotate |
|---|---|
| API token | Stop the server, replace `token` in `config.json` with `openssl rand -base64 32`, start it. Clients read the file, so they pick it up. |
| Sealing key | Not rotatable in place. Move the data directory aside, run `agentbase init`, and add provider keys, logins and connections again. |
| A provider key | `agentbase provider add <provider> [name]` again (it replaces the stored key), then revoke the old one at the provider. |
| An agent login | Sign in again locally, then `agentbase login <agent>`. |
| A forge or connector token | `agentbase disconnect <connector>`, revoke it at the service, `agentbase connect <connector>` with a new one. |
| A device token | `agentbase machines delete <device>` and register it again. |

## Running on a shared or remote host

agentbase has a single user and a single bearer token. Anyone who can reach the API with the token controls every
machine and can start agents with your logins. If you run it on a remote host:

- keep `host` on `127.0.0.1` and reach it over SSH port forwarding (`ssh -L 3000:127.0.0.1:3000 host`), or bind it
  only to a private network interface (Tailscale, WireGuard);
- never expose the API port to the internet; it has no TLS and no rate limiting;
- run it under its own OS user, with the data directory owned by that user;
- copy `config.json` to the computers that run the CLI (mode 0600) and set `host`/`port` there to the forwarded address.

## Costs and cleanup

Sandboxes bill to your provider accounts. agentbase pauses idle sandboxes and sets a hard lifetime on each, but:

- `agentbase machines list` shows what is running;
- `agentbase machines delete <name>` destroys a machine's sandbox;
- sandboxes agentbase created carry the tag `agentbase_machine`, so you can find any left behind in the provider's console;
- each provider account also keeps one base image (template or snapshot) named `agentbase-<hash>`; old ones can be deleted
  after an upgrade.

## Logs

The server logs to stdout and stderr (one line per startup, errors with stack traces). The ACP adapter logs to stderr
and to `logs/acp-<machine>.log` in the data directory. Nothing logs a secret: values are scrubbed from stored events, and keys never
appear in error messages.
