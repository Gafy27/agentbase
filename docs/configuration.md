# Configuration

agentbase reads one file, `config.json`, in its data directory. Everything in it except the token and the sealing key
has a default, so a fresh `agentbase init` writes a short file and the rest comes from the schema in
[`src/config.ts`](../src/config.ts). [`config.example.json`](../config.example.json) lists every setting with its
default; a test keeps the two in sync.

## Where it lives

| What | Where |
|---|---|
| Data directory | `$AGENTBASE_HOME` when set, else `~/.agentbase` |
| Config | `<data dir>/config.json`, which must be mode 0600 or stricter. The server and the CLI refuse a looser file. |
| Database | `<data dir>/agentbase.db` (SQLite), or `dbFile` when set |
| Per-machine state of the desktop ADE launcher | `<data dir>/ade/` |

The CLI, the server and the desktop app all resolve the data directory the same way, so one `AGENTBASE_HOME` serves
all three. To run a second, separate instance, give it its own `AGENTBASE_HOME` and its own `port`.

Changes take effect when `agentbase serve` restarts.

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `AGENTBASE_HOME` | CLI, server, desktop app | The data directory. |
| `AGENTBASE_DEVICE_TOKEN` | `agentbase daemon` | The device token, when not passed as `--token` (see [devices.md](devices.md)). |

Provider keys, agent logins and forge tokens are **not** environment variables. They are stored sealed in the database
with `agentbase provider add`, `agentbase login` and `agentbase connect`. [`.env.example`](../.env.example) lists
the two variables above.

## Core settings

| Key | Default | Meaning |
|---|---|---|
| `host` | `127.0.0.1` | The address the API listens on. |
| `port` | `3000` | The API port. The CLI and the desktop app call `http://<host>:<port>`. |
| `token` | written by `init` | The bearer token the CLI and desktop app send. 32 random bytes. The server keeps only its SHA-256 in the database (`api_tokens`), so a revoked one stays refused after a restart. Replacing the value and restarting makes the new one the `config` token and refuses the old one. |
| `sealKey` | written by `init` | The AES-256-GCM key that seals stored secrets. Losing it makes every stored secret unreadable. |
| `dataDir` | see above | Overrides the data directory from inside the file. Rarely useful. |
| `dbFile` | `<data dir>/agentbase.db` | The SQLite file. |
| `defaultAgent` | unset (the agents registry's default, `claude-code`) | The agent a session runs when the request names none. An unknown name stops the server at start. |
| `agents.<name>.models` | the agent's own list | Replaces the models an agent offers (`[{"id", "name"}]`); the first is the default. |
| `image.args` | `{}` | Values for `image/Dockerfile`'s ARGs (CLI versions). A changed value is a new image; an unknown ARG is refused. |

## Connectors (`connectors`)

| Key | Default | Meaning |
|---|---|---|
| `AGENTBASE_BITBUCKET_API` | `https://api.bitbucket.org/2.0` | The Bitbucket API base. |

Tools come from Composio, not from a setting here: the `composio` block below, and `COMPOSIO_API_KEY` in the control
plane's environment ([composio.md](composio.md)). Git forges need no setting: their tokens reach the sandbox through a
git credential helper.

### Composio (`composio`)

| Key | Default | What it does |
|---|---|---|
| `composio.baseUrl` | `https://backend.composio.dev` | The Composio API. The session's MCP endpoint must share its origin. |
| `composio.sessionLifetimeSeconds` | `3600` | The estimated life of a session credential (the SDK reports none). |
| `composio.renewMarginSeconds` | `300` | A session this close to its estimated end is replaced before a launch. |
| `composio.serverName` | `"composio"` | The name of the box's one MCP server entry. |
| `composio.sessionPreset` | `"meta"` | `meta`, or `direct_tools` to expose each tool with its own schema. |
| `composio.syncSweepSeconds` | `60` | How often the server checks the running machines with a paired ADE for a tool sync that is due. Keep it under `renewMarginSeconds`. |
| `composio.syncBackoffSeconds` | `30` | The wait after a failed tool sync of a machine. It doubles per failure in a row. |
| `composio.syncBackoffMaxSeconds` | `900` | The longest that wait grows to. |
| `composio.homeFileMode` | `"600"` | The mode of an ADE agent's MCP config file on the sandbox. It holds the box's credential, so it is never looser than `600`. |

### GitHub App sign-in (`github`)

| Key | Default | What it does |
|---|---|---|
| `github.appClientId` | `Iv23liv6sHimEfVTA4Db` (the agentbase App) | The Client ID of the GitHub App people sign in with ([connectors.md](connectors.md#sign-in-with-a-github-app)). Not a secret. Set it to sign in with your own App. |
| `github.appSlug` | `agentbase-cloud` | The App's URL name (`github.com/apps/<slug>`). The install page is built from it. |
| `github.renewMarginMinutes` | `60` | A sign-in whose token ends sooner than this is renewed. |
| `github.renewSweepSeconds` | `300` | How often the server renews the sign-ins near their end and gives the new token to the running sandboxes. Keep it well under the margin. |
| `github.callSeconds` | `30` | How long one call to GitHub may take. |

## Sandbox providers

Each provider's API key is stored with `agentbase provider add`. The blocks below only hold provider settings
that are not secrets.

| Key | Default | Meaning |
|---|---|---|
| `sandbox.idleMinutes` | `10` | The idle timeout a machine gets when it names none. |
| `sandbox.busyStaleMinutes` | `60` | How long an attached terminal with no output, or an ADE that says busy with no new events, keeps a sandbox up before it counts as idle. |
| `sandbox.sizes.<provider>` | the provider's own | `{"pairs": [[cpu, gib], ...]}` or `{"cpu": [min, max], "memory": [min, max]}`: the sizes a record may name. |
| `sandbox.defaultSizes.<provider>` | the provider's own | `{"cpu", "memory_gib"}` (null keeps the image's size). |
| `instabox.activityProbeDir` | `/usr/local/lib/instabox/activity.d` | InstaBox's guest-agent activity directory, where an ADE's idle probe goes. |
| `boat.maxCommandSeconds` | `600` | The longest command Boat runs. |
| `sandbox.pollChunkBytes` | `262144` | The most bytes of a turn's log one poll reads. Kept under the smallest provider output cap. |
| `instabox.template` | `universal` | The InstaBox template the base snapshot is built on. Needs Node 22 and apt. |
| `freestyle.rootUser` | `root` | The Freestyle VM user that system steps run as. |
| `agent37.api` / `agent37.exec` | Agent37's public endpoints | Its control plane and command endpoint. |
| `agent37.template` | `agent37-base` | The template the base snapshot is built on. |
| `agent37.type` | `default` | `default`, `performance`, `vm` or `burstable`. `eu` and `ap-south` only serve `vm` and `performance`. |
| `agent37.region` | `us` | `us`, `eu` or `ap-south`. |
| `agent37.retries` | `3` | Retries while Agent37 says a request may be sent again. |
| `boxd.api` | `https://boxd.sh:9443` | The boxd API. `boxd.region` and `boxd.image` are optional; the account's own are used when unset. |
| `boat.api` | `https://boat.dev/api/v1` | The Boat API. |
| `vercel.image` | `vercel/sandbox/universal` | The image the base snapshot is built on. |
| `vercel.architecture` | `amd64` | `amd64` or `arm64`. The image recipe downloads amd64 binaries. |
| `vercel.region` | the project's | Optional. |
| `vercel.sessionMinutes` | `45` | How long one Vercel sandbox session runs before Vercel stops it (Hobby allows 45, Pro up to 1440). The disk is kept. |

## Service ADEs (`ades.<name>`)

`ades` holds one block per ADE, keyed by its name. The config schema names no ADE: each paired ADE's folder declares its defaults
(T3 Code's are in [`src/ades/t3/settings.ts`](../src/ades/t3/settings.ts)) and checks its block with its own zod schema, when it is used.
A block with a value the schema refuses stops the server at start, or fails the call that uses it. Every paired ADE takes the keys below;
the defaults shown are T3 Code's (`ades.t3`), and Orca's (`ades.orca`) follow the table. A terminal ADE (Herdr, Amp) has no block.

| Key | Default | Meaning |
|---|---|---|
| `prefix` | `/opt/t3` | Install directory on the sandbox. |
| `bin` | `/usr/local/bin/t3` | The link on PATH. |
| `unit` | `agentbase-t3` | The systemd unit name. A sandbox running the old `t3-instabox` unit is moved to it on the next install. |
| `port` | `3774` | The port the server listens on in the sandbox. |
| `workdir` | `$HOME/workspace` | The project directory, expanded on the sandbox. |
| `probeDir` | the provider's activity directory, else `/usr/local/lib/agentbase/activity.d` | Where the idle probe is installed. |
| `releases` | T3 Code's GitHub releases | Where the pinned version is downloaded from. |
| `pairLabel` | `agentbase` | The label a pairing link carries. |
| `versionSeconds` / `startSeconds` | `5` / `60` | How long a version check and a start may take. |

Orca's defaults are in [`src/ades/orca/index.ts`](../src/ades/orca/index.ts): `prefix` `/opt/orca`, `bin` `/usr/local/bin/orca-ide`,
`port` `6768`, `unit` `agentbase-orca`, and `releases` Orca's GitHub releases. The install takes the desktop app's version of Orca's
server-only tarball for the sandbox's architecture (x64 or arm64), checked against the release's `orca-server-sha256sums.txt`. The server
keeps its profile in `~/.orca-agentbase/<machine identity>`. `pairLabel` has no effect: Orca names a paired server itself.

### The relay (`ades.t3.relay`)

T3 Code pairs with a relay on `127.0.0.1` instead of the sandbox's published port. The relay holds the connection to the sandbox only while the user is active, so the sandbox can pause (see [`src/ades/t3/relay/index.ts`](../src/ades/t3/relay/index.ts)).

The relay also sets each T3 project's thread default to `worktree`, once per project, so every new thread runs in its own git worktree and branch. It sets it when the project first shows in T3's shell, and records the ids it set in the sandbox's `*.projects.json` file, so a later choice in T3 Code is kept. A project folder that is not a git repository keeps the folder itself. Threads started with the T3 CLI follow the same default.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `"any"` | `"any"`: the relay serves every version of T3 Code. `true`: only the `testedVersions`. `false`: no relay. |
| `portBase` | `37800` | The first port a sandbox's relay takes. A sandbox keeps its port, and no port is given to another sandbox, even after the sandbox is deleted. |
| `testedVersions` | `["0.1.13", "0.1.16"]` | The T3 Code versions the relay is used with. |
| `idleMs` | `90000` | The relay holds the sandbox this long after the last user action or orchestration state change, then asks T3 whether an agent works. T3 Code's own calls (reports, background probes, subscriptions, reads) do not count. |
| `busyRecheckMs` | `30000` | While an agent works, the relay checks again this long after the last check found one. The sandbox is held meanwhile. |
| `pingMs` / `silenceMs` | `10000` / `30000` | How often a held socket is pinged, and how long silence means it is dead. `silenceMs` must be longer than `pingMs`. |
| `renewBeforeMs` | `600000` | A DPoP token is renewed this long before it ends. |
| `pairingTtlMinutes` | `5` | The lifetime of the pairing credential, and of the code T3 Code is given. |
| `drainMs` | `10000` | After a wake, T3 Code's socket closes once its calls finish, or after this long. |
| `clientTokenSeconds` / `ticketSeconds` | `31536000` / `300` | The lifetimes of the tokens and WebSocket tickets the relay gives T3 Code. |

## Timeouts (`timeouts`)

| Key | Default | Meaning |
|---|---|---|
| `safetyNetMinutes` | `60` | The provider-side lifetime or auto-stop set on a sandbox, so one left running by a crash still stops. |
| `imageBuildMinutes` | `30` | The deadline for building a base image or snapshot. |
| `imageStepMinutes` | `10` | The deadline for one step of an image recipe, on providers that build by running steps. |
| `installMinutes` | `15` | The deadline for installing an ADE's server in a sandbox (its release download and unpack). |
| `imagePollSeconds` | `15` | How often a build's status is checked. |
| `providerCallSeconds` | `120` | The deadline for one provider call (start, exec). |
| `sandboxPollMs` | `1000` | How often a starting or waking sandbox is checked. |
| `sshCertificateSeconds` | `3600` | The lifetime of the SSH certificate the CLI gets for a session. |
| `devicePollSeconds` / `deviceCommandSeconds` | `25` / `600` | A device daemon's long poll, and how long a command sent to a device may take. |
| `turnPollMs`, `turnPollMaxMs`, `turnPollGrowth` | `250`, `5000`, `2` | The backoff of the loop that reads a headless turn's output. |
| `turnProviderRetries` | `3` | Failed polls in a row before a turn's stream reports the provider unreachable. |
| `eventStreamMs` | `250` | How often an open event stream checks for new events. |
| `approvalSeconds` | `600` | How long a tool call waits for the client's approval before it is denied. |
| `approvalGraceSeconds` | `10` | How much longer the agent's own hook timeout is, so agentbase's deny always comes first. |
| `deviceRetrySeconds` / `machineSyncSeconds` | `5` / `10` | A device daemon's retry wait, and the interactive session's machine sync. |
| `reattachMinSeconds` / `reattachMaxSeconds` / `reattachWindowSeconds` | `1` / `10` / `300` | The CLI's reattach after a dropped connection: the first wait (doubling), the longest wait, and how long it keeps trying before it gives up. |
| `idleCheckSeconds` | `60` | How often the server reads each running sandbox to pause the idle ones. |
| `streamReconnect*` | `250` ms, `5000` ms, ×`2`, `30` attempts | The ACP adapter's reconnect backoff when the server restarts. |

## Limits (`limits`)

| Key | Default | Meaning |
|---|---|---|
| `loginDays` | `365` | How long a stored agent login is kept. |
| `loginRefreshHours` | `48` | A stored Codex sign-in whose access token runs out within this many hours is refreshed before a run takes its copy. |
| `retryAfterSeconds` | `1` | The `Retry-After` a 429 carries, and Agent37's retry wait. |

## Example

A server reachable on a private network:

```json
{
  "host": "0.0.0.0",
  "token": "…written by init…",
  "sealKey": "…written by init…",
  "composio": {
  },
  "defaultAgent": "codex"
}
```

Read [self-hosting.md](self-hosting.md) before you listen on anything other than `127.0.0.1`.
