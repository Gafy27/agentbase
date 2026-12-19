# HTTP API

The CLI, the ACP adapter and the desktop app are clients of one HTTP API served by `agentbase serve` on
`http://127.0.0.1:3000` (`host` / `port` in [configuration](configuration.md)). The routes are defined in
[`src/api/server.ts`](../src/api/server.ts); every request body is checked with zod there.

The API is for one local user. It is not versioned yet and may change between releases.

## Authentication

Every request carries a bearer token. The config's token is the first one; the server keeps only its SHA-256, so
`config.json` is the only place it is written. More tokens are made for other clients with `agentbase token new <name>`
(shown once), listed with `agentbase token list`, and revoked with `agentbase token revoke <name>`. The last working token
cannot be revoked. A request carries the token from `config.json`:

```bash
TOKEN=$(jq -r .token ~/.agentbase/config.json)
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:3000/machines
```

A wrong or missing token gets `401` with an empty body. Routes under `/device/` take a device token instead.

## Errors

Errors are JSON: `{ "error": "…" }`. A body that fails validation is `400` with `{ "error": "invalid request", "issues": [...] }`.
A known failure cause (provider down, sandbox gone, login missing, …) adds `"cause"` and, when it concerns one agent,
`"agent"`. Common statuses: `404` unknown machine or route, `409` conflict (a turn already running, a device
machine with no sandbox, a machine name taken with other settings), `410` the provider removed the sandbox, `422` an
input the server cannot run (a refused provider key, a model the agent does not run).

## Routes

`:id` for a machine is its name.

### Registries

| Route | Returns |
|---|---|
| `GET /sandbox-providers` | Each provider's `name`, allowed `sizes`, and `keyFields` for multi-part keys. |
| `GET /agents` | Each agent's `name`, `label`, `binary`, login `provider`, whether it takes an `apiKey`, and its `models`. |
| `GET /connectors` | Each connectable git connector's `name`, `connect` kind, `fields`, and whether it is a `git` forge. Tools are `/tools`. |
| `GET /ades` | Every ADE: its `name`, `label` and `kind` (`pair` or `terminal`). A paired ADE also gives its `removeFrom`, its pairing link's `scheme`, and its desktop app's `desktop` version on this computer (null when none). |

### API tokens

The bearer tokens this API accepts. The `config` token is the one in `config.json`; the others are made here or with
`agentbase token new`. Only each token's SHA-256 is stored.

| Route | Body | Does |
|---|---|---|
| `GET /tokens` | | Each token's `name`, `created_at`, `last_used_at` and `revoked_at` (null while it works). Never a value. |
| `POST /tokens` | `{ name }` | Makes a token and returns `{ name, token }` (201). The value is shown only in this reply. A name in use is 409. |
| `DELETE /tokens/:name` | | Revokes it (204). Revoking the last token that works is 409; an unknown or already revoked name is 404. |

A revoked token is refused at once and stays refused after a restart. If `config.json` gets a new token, the server
replaces the `config` token with it on the next start, so the old value is refused.

### Machines

| Route | Body / query | Does |
|---|---|---|
| `GET /machines` | | Lists machines with `state` (`running` / `paused`) and `kind` (`sandbox` / `device`), synced with the provider first. |
| `GET /machines/:id` | | One machine. |
| `POST /machines` | `{ name, provider, cpu?, memory_gib?, timeout_minutes?, image?, connection? }` | Creates a machine (201), or returns the existing one when the settings match (200; 409 when they differ). `provider: "device"` returns a one-time `token`. |
| `DELETE /machines/:id` | | Ends its sessions and deletes it and its sandbox. |
| `POST /machines/:id/pause` / `resume` | | Pauses or resumes the sandbox. |
| `POST /machines/:id/check` | `?agent=` | What `agentbase acp --check` prints: state and blocking causes. Starts the sandbox if needed. |
| `GET /machines/:id/sessions` | | Agent sessions on the machine, newest first. |
| `POST /machines/:id/install-ade` / `pair-ade` | `{ ade }` | Installs or re-pairs a paired ADE (a `pair` kind) and returns a pairing `link` once. A terminal ADE is not one of these. |

### Provider keys and logins

| Route | Body | Does |
|---|---|---|
| `GET /providers` | | Saved sandbox provider keys (names only). |
| `POST /providers` | `{ provider, name?, key }` or `{ provider, name?, fields }` | Checks the key with the provider, seals and saves it. |
| `DELETE /providers/:provider` | `?name=` | Removes a key. |
| `GET /subscriptions` | | Stored agent logins (provider and expiry, never the value). |
| `POST /subscriptions` | `{ provider, credentials }` | Stores an agent login file (`provider` is `anthropic`, `openai` or `xai`). |

### Connections

| Route | Body | Does |
|---|---|---|
| `GET /connections` | | Connector connections, with account, access and whether broken. A sign-in also has `signed_in_as` and `expires_at` (when its token ends; the server renews it before then). |
| `POST /connections` | `{ connector, key, ...fields }` or `{ connector, ...fields }` | Adds a connection. |
| `POST /connections/:connector/sign-in` | `{ client_id?, base_url? }` | Starts a sign-in with no key, for a connector whose `GET /connectors` entry has `sign_in` (GitHub's device flow through a GitHub App). Returns `{ flow, user_code, verification_uri, expires_in, interval }`. `client_id` defaults to `github.appClientId`; with neither, 409. A refusal from GitHub (a wrong Client ID, device flow turned off) is a 422. |
| `POST /connections/sign-ins/:flow` | | Asks GitHub once whether the person approved: `{ state: "pending", interval }`, `"denied"`, `"expired"`, or `{ state: "connected", id, connector, login }`. GitHub is not asked sooner than its interval. An unknown or finished flow is a 404. |
| `DELETE /connections/:id` | | Removes it. |
| `GET /tools` | | The tools this person has enabled, as `{ tool }` (a Composio toolkit slug). |
| `POST /tools/:id/enable` | | Enables a tool. The slug is checked with Composio: one it does not have is a 404. |
| `DELETE /tools/:id` | | Disables it. |
| `POST /tools/:id/connect` | | Returns `{ url }`, the Composio link that connects the tool. Needs `COMPOSIO_API_KEY` on the control plane. |
| `GET /tools/catalog` | | Composio's toolkit catalog: each toolkit's `slug`, `name`, `logo` and `description`, most used first (Composio's usage order). Kept for `composio.catalogTtlSeconds`; one page of `composio.catalogLimit` toolkits. Needs `COMPOSIO_API_KEY`. |
| `GET /tools/connected` | | The toolkits this person has an active connection to, as `{ tool }`. Needs `COMPOSIO_API_KEY`. |

### Interactive sessions

| Route | Body | Does |
|---|---|---|
| `POST /agent-session` | `{ name, agent?, model?, repo?, resume? }` | Starts a session; returns `session`, the `command` it runs, `attach` (`pty` / `ssh` / null) and notices. |
| `GET /agent-session/terminal` (websocket) | `?name=&session=` | The relayed pty, for `pty` providers. |
| `POST /agent-session/ssh` | `{ name, session, publicKey }` | Short-lived SSH credentials for that key, for `ssh` providers. |
| `POST /agent-session/end` | `{ name, session }` | Reads back and stores a refreshed login. |

### Headless sessions (used by the ACP adapter)

| Route | Body / query | Does |
|---|---|---|
| `POST /agent-sessions` | `{ machine, agent?, model?, policy?, repo? | bundle + base_sha, patch? }` | Creates a session from a repo URL, or a base64 git bundle and an optional patch. |
| `GET /agent-sessions/:id` | | The session, its current model and the agent's models. |
| `POST /agent-sessions/:id/model` | `{ model }` | Sets the model of the next turn. |
| `POST /agent-sessions/:id/turns` | `{ text }` | Starts a turn (202). `409` if one is running. |
| `GET /agent-sessions/:id/events` | `?after=N&turn=` | Server-sent events, resuming after event `N`. |
| `POST /agent-sessions/:id/approvals` | `{ request, decision }` | Answers a pending tool approval (`allow` / `deny`). |
| `POST /agent-sessions/:id/cancel` | | Cancels the running turn. |
| `POST /agent-sessions/:id/end` | | Ends the session. |

### Devices

| Route | Does |
|---|---|
| `POST /device/poll` | Long-polls for a command (204 when none). Device token. |
| `POST /device/result` | Posts a command's result. Device token. |
