# CLI reference

```
agentbase <command> [arguments]
agentbase --help
agentbase --version
```

Every command except `init`, `serve` and `daemon` talks to one server. The server is `AGENTBASE_URL` with `AGENTBASE_TOKEN`
when both are set, else the one `--server NAME` names, else the current one. `local` is the `agentbase serve` at
`http://<host>:<port>` from `config.json`, and it always exists. The data directory is `$AGENTBASE_HOME` or `~/.agentbase`.

Other servers are kept in `servers.json` (mode 0600) in the data directory, with their https address and sign-in. A plain
`http` address is accepted only on a loopback address. `AGENTBASE_URL` and `AGENTBASE_TOKEN` are never written to a file.

Secrets (provider keys and tokens) are always typed hidden at a prompt. They are never read from
flags, arguments or pipes, so they do not land in shell history.

## Setup

| Command | What it does |
|---|---|
| `agentbase init` | Creates the data directory, `config.json` (mode 0600, with a random token and sealing key) and the database. Runs once; refuses to overwrite. |
| `agentbase serve` | Runs the API in this terminal. Ctrl-C stops it. |
| `agentbase server add <name> <url>` | Adds a server. The address must be `https`, or `http` on a loopback address. |
| `agentbase server use <name>` | Makes a server the current one. |
| `agentbase server list` | Lists the servers, marks the current one, and says whether each is signed in. |
| `agentbase server remove <name>` | Ends the sign-in there and forgets the server. `local` cannot be removed. |
| `agentbase login` | Signs in to the current server (or `--server NAME`) with the owner's password. A terminal asks for it hidden; a pipe gives it on its first line, as in `echo "$PASSWORD" \| agentbase login`. The password is sent once and not stored. On `local` it says no sign-in is needed. |
| `agentbase logout` | Ends the sign-in to the current server at the server, and removes its tokens from `servers.json`. |
| `agentbase tokens create <name> [--scopes a,b] [--expires-in-days N]` | Creates an API token and prints it once. Default scopes are `machines:read,sessions:write`; `admin` must be named. |
| `agentbase tokens list` | Lists the API tokens on the current server. |
| `agentbase tokens revoke <id>` | Revokes an API token. |

## Sandbox provider keys

| Command | What it does |
|---|---|
| `agentbase provider add <provider> [name]` | Saves a key (default name `default`). Checked with one read-only call first. Vercel asks for team ID, project ID and token. |
| `agentbase provider list` | Lists saved keys by provider and name. |
| `agentbase provider remove <provider> [name]` | Removes a key. |

Providers: `e2b`, `daytona`, `instabox`, `sandboxplease`, `freestyle`, `agent37`, `boxd`, `boat`, `vercel`
([sandbox-providers.md](sandbox-providers.md)).

## Machines

| Command | What it does |
|---|---|
| `agentbase machines create <name> --provider <p> [flags]` | Creates a machine. Flags: `--cpu N`, `--memory-gib N`, `--timeout-minutes N`, `--image I`, `--connection C`. With `--provider device` it registers a device and prints its token once ([devices.md](devices.md)). |
| `agentbase machines list` | Lists machines with provider, size and state (`running`, `paused`). |
| `agentbase machines delete <name>` | Ends the machine's sessions and deletes the machine and its sandbox. |
| `agentbase token new <name>` | Makes an API token for another client (a second computer, a script). Its value is printed once; copy it then. A name in use is refused. |
| `agentbase token list` | Lists the API tokens: name, whether it is active, and when it was last used. Never a value. |
| `agentbase token revoke <name>` | Revokes a token at once. The last one that works cannot be revoked. |

Machine names are lowercase letters, digits and dashes.

## Agent logins

| Command | What it does |
|---|---|
| `agentbase login claude` | Stores your Claude Code login from this computer. |
| `agentbase login codex [--api-key]` | Stores your Codex login, or an OpenAI API key typed hidden. |
| `agentbase login grok` | Stores your Grok login. |

See [agents.md](agents.md).

## Running agents

| Command | What it does |
|---|---|
| `agentbase claude <machine> [--repo <url> \| --pick] [--resume <session>] [--verbose]` | Runs Claude Code on the machine in this terminal. |
| `agentbase codex <machine> ...` | The same for Codex. |
| `agentbase grok <machine> ...` | The same for Grok. |
| `agentbase sessions <machine>` | Lists the machine's agent sessions, newest first. |

`--repo` takes an https, ssh or `git@host:owner/repo` URL. The sandbox clones it once; each session gets its own
worktree. `--pick` lists the GitHub repositories your connection can see (up to 300, most recently updated first), so you choose one by number or by typing part of its name. The session then starts from that repo's default branch, as `--repo` would. `--pick` needs a terminal and does not combine with `--repo` or `--resume`. `--resume` takes a session id from `sessions`.

## Connectors

| Command | What it does |
|---|---|
| `agentbase connect <connector>` | Connects `github`, `gitlab` or `bitbucket`, asking for the fields the server lists. Any other name is a Composio tool: `agentbase connect gmail` enables it and prints the link that connects it ([composio.md](composio.md)). |
| `agentbase tools` | Lists the tools you have enabled. |
| `agentbase tools enable <tool>` | Enables a Composio toolkit, checked with Composio. |
| `agentbase tools disable <tool>` | Disables it. |
| `agentbase tools connect <tool>` | Prints the link that connects a tool. |
| `agentbase connect list` | Lists connections. |
| `agentbase disconnect <connector> [--account A]` | Removes a connection; `--account` picks one when there are several. |

See [connectors.md](connectors.md).

## Editors (ACP)

| Command | What it does |
|---|---|
| `agentbase acp --machine <name> [--client <id>] [--permissions ask|edits|all] [--cwd <path>]` | Serves an ACP agent on stdio. Started by the editor, not by hand. |
| `agentbase acp --check --machine <name>` | Prints the machine's state and anything that would stop a session starting. Exits 0 only when a session could start. |

`--client` is `generic` (default), `t3code` or `zed`. See [acp.md](acp.md).

## Devices (experimental)

| Command | What it does |
|---|---|
| `agentbase daemon --token <token> [--server <url>]` | Runs on a computer registered as a device machine. The token can also come from `AGENTBASE_DEVICE_TOKEN`. |

See [devices.md](devices.md).

## Exit codes

`0` on success, `1` on any error, with the reason on stderr.
