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
all three. To run a second, separate instance, give it its own `AGENTBASE_HOME` and its own `port` and
`gatewayPort`.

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
| `host` | `127.0.0.1` | The address the API and the gateway listen on. |
| `port` | `3000` | The API port. The CLI and the desktop app call `http://<host>:<port>`. |
| `gatewayPort` | `3001` | The connector gateway port, in the same process. |
| `token` | written by `init` | The bearer token every API call carries. 32 random bytes. |
| `sealKey` | written by `init` | The AES-256-GCM key that seals stored secrets. Losing it makes every stored secret unreadable. |
| `dataDir` | see above | Overrides the data directory from inside the file. Rarely useful. |
| `dbFile` | `<data dir>/agentbase.db` | The SQLite file. |
| `defaultAgent` | unset (the agents registry's default, `claude-code`) | The agent a session runs when the request names none. An unknown name stops the server at start. |
| `agents.<name>.models` | the agent's own list | Replaces the models an agent offers (`[{"id", "name"}]`); the first is the default. |
| `image.args` | `{}` | Values for `image/Dockerfile`'s ARGs (CLI versions). A changed value is a new image; an unknown ARG is refused. |

## Connectors (`connectors`)

| Key | Default | Meaning |
|---|---|---|
| `AGENTBASE_FIRECRAWL_URL` | `http://firecrawl.localhost:<gatewayPort>` | The URL a sandbox uses to reach the Firecrawl connector through the gateway. |
| `AGENTBASE_FIRECRAWL_UPSTREAM` | `https://api.firecrawl.dev` | Where the gateway forwards Firecrawl calls. Point it at a self-hosted Firecrawl. |
| `AGENTBASE_MCP_URL` | `http://mcp.localhost:<gatewayPort>` | The URL a sandbox uses to reach the MCP connector through the gateway. |
| `AGENTBASE_BITBUCKET_API` | `https://api.bitbucket.org/2.0` | The Bitbucket API base. |

The `*.localhost` defaults only resolve on this computer. A cloud sandbox cannot reach them; to use the Firecrawl
or MCP connectors from a cloud sandbox, expose the gateway and set these URLs to the public names (see
[deployment.md](deployment.md#exposing-the-gateway)). Git forges do not need the gateway: their tokens reach the
sandbox through a git credential helper.

## Sandbox providers

Each provider's API key is stored with `agentbase provider add`. The blocks below only hold provider settings
that are not secrets.

| Key | Default | Meaning |
|---|---|---|
| `sandbox.idleMinutes` | `10` | The idle timeout a machine gets when it names none. |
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

## Service ADEs (`ades.t3`)

Settings for the T3 Code server that the desktop app can install on a machine (see [acp.md](acp.md)).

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

## Gateway safety (`ssrf`)

URLs that come from users, such as an MCP server URL or a self-managed GitLab base URL, are refused when they point at
a private, loopback or link-local address, or at one of these names.

| Key | Default |
|---|---|
| `ssrf.names` | `["localhost", "metadata", "metadata.google.internal"]` |
| `ssrf.suffixes` | `[".localhost", ".internal"]` |

## Timeouts (`timeouts`)

| Key | Default | Meaning |
|---|---|---|
| `safetyNetMinutes` | `60` | The provider-side lifetime or auto-stop set on a sandbox, so one left running by a crash still stops. |
| `imageBuildMinutes` | `30` | The deadline for building a base image or snapshot. |
| `imageStepMinutes` | `10` | The deadline for one step of an image recipe, on providers that build by running steps. |
| `imagePollSeconds` | `15` | How often a build's status is checked. |
| `providerCallSeconds` | `120` | The deadline for one provider call (start, exec). |
| `sandboxPollMs` | `1000` | How often a starting or waking sandbox is checked. |
| `proxyRequestMs` | `600000` | The deadline for one request through the gateway. |
| `sshCertificateSeconds` | `3600` | The lifetime of the SSH certificate the CLI gets for a session. |
| `devicePollSeconds` / `deviceCommandSeconds` | `25` / `600` | A device daemon's long poll, and how long a command sent to a device may take. |
| `turnPollMs`, `turnPollMaxMs`, `turnPollGrowth` | `250`, `5000`, `2` | The backoff of the loop that reads a headless turn's output. |
| `turnProviderRetries` | `3` | Failed polls in a row before a turn's stream reports the provider unreachable. |
| `eventStreamMs` | `250` | How often an open event stream checks for new events. |
| `approvalSeconds` | `600` | How long a tool call waits for the client's approval before it is denied. |
| `approvalGraceSeconds` | `10` | How much longer the agent's own hook timeout is, so agentbase's deny always comes first. |
| `deviceRetrySeconds` / `machineSyncSeconds` / `reattachSeconds` | `5` / `10` / `3` | A device daemon's retry wait, the interactive session's machine sync, and the CLI's wait before reattaching. |
| `streamReconnect*` | `250` ms, `5000` ms, ×`2`, `30` attempts | The ACP adapter's reconnect backoff when the server restarts. |

## Limits (`limits`)

| Key | Default | Meaning |
|---|---|---|
| `inFlight` | `8` | Concurrent gateway requests on one stored credential before new ones get a 429. |
| `loginDays` | `365` | How long a stored agent login is kept. |
| `retryAfterSeconds` | `1` | The `Retry-After` a 429 carries, and Agent37's retry wait. |

## Example

A server reachable on a private network, with a self-hosted Firecrawl:

```json
{
  "host": "0.0.0.0",
  "token": "…written by init…",
  "sealKey": "…written by init…",
  "connectors": {
    "AGENTBASE_FIRECRAWL_UPSTREAM": "https://firecrawl.internal.example.com",
    "AGENTBASE_FIRECRAWL_URL": "https://firecrawl.gw.example.com",
    "AGENTBASE_MCP_URL": "https://mcp.gw.example.com"
  },
  "defaultAgent": "codex"
}
```

Read [self-hosting.md](self-hosting.md) before you listen on anything other than `127.0.0.1`.
