# Editors and ACP

agentbase speaks the [Agent Client Protocol](https://agentclientprotocol.com). An ACP client (Zed, T3 Code, or any
other) starts `agentbase acp --machine <name>` as a local stdio process; the adapter turns each prompt into a headless
turn on that machine. The adapter is the same for every client; what differs is one profile file in
[`src/acp/profiles/`](../src/acp/profiles/).

Headless turns run Claude Code today (see [agents.md](agents.md)).

## What happens to your project

The adapter finds the repository the client's folder is in and sends it with the session:

- a commit that is on origin is cloned from origin in the sandbox; any other commit is sent as a git bundle;
- uncommitted changes go as a patch on that commit, except secret-named files (`.env*`, `*.pem`, `id_*`, `*.key`,
  `credentials*`), files whose changes look like a credential, and patches over 1 MiB. Anything left out is named in a
  message to the client;
- a folder that is not a repository, or a repository with no commit, starts with an empty workspace.

## Permissions

`--permissions` sets what the agent may do without asking:

| Mode | Behavior |
|---|---|
| `ask` | Every tool that is not a read asks the client. Default for every profile. |
| `edits` | File edits run without asking; other tools ask. |
| `all` | Nothing asks. |

A request the client does not answer within `timeouts.approvalSeconds` is denied.

## Configure a client

### Zed

Agent Settings → External Agents → Add Custom Agent. One entry per machine:

```json
{
  "agent_servers": {
    "agentbase-dev": {
      "type": "custom",
      "command": "agentbase",
      "args": ["acp", "--machine", "dev", "--client", "zed"]
    },
    "agentbase-build": {
      "type": "custom",
      "command": "agentbase",
      "args": ["acp", "--machine", "build", "--client", "zed", "--permissions", "edits"]
    }
  }
}
```

`zedAgentServers` in [`src/acp/profiles/zed.ts`](../src/acp/profiles/zed.ts) builds this object.

### T3 Code

Settings → Providers → Show more → a local ACP command. One card per machine, the executable and each argument in its
own row:

```
Executable   agentbase
Argument 1   acp
Argument 2   --machine
Argument 3   dev
Argument 4   --client
Argument 5   t3code
```

| T3 thread mode | Card |
|---|---|
| Supervised | `--permissions ask`: each non-read tool prompts. |
| Auto-accept edits | `--permissions ask`: T3 answers edit requests itself and prompts for the rest. |
| Auto | `--permissions ask` (`edits` also works). |
| Full access | A separate card with `--permissions all`. |

### Any other client

Use `agentbase` as the command and `acp --machine <name>` as its arguments. Without `--client`, the `generic`
profile applies.

### A folder that is not a repository

Some clients start the adapter from their own folder. Pass `--cwd <absolute path>` to name the repository to use
then; a session whose folder is inside a repository still uses that one.

## Check a machine first

```bash
agentbase acp --check --machine dev
```

Run it in the project folder. It prints the machine's state and each problem that would stop a session (server down,
token refused, unknown machine, provider down, sandbox gone, agent CLI missing, login missing), and exits 0 only when a
session could start. It starts the sandbox if none runs.

The adapter writes its logs to stderr and to `logs/acp-<machine>.log` in the data directory; stdout carries only JSON-RPC.

## Failure texts

Every client shows the same text for a cause: the texts are in [`src/acp/failures.ts`](../src/acp/failures.ts) and the
causes in [`src/agent/failures.ts`](../src/agent/failures.ts). No cause is sent as JSON-RPC `-32000`, which ACP reserves
for authentication.

## Adding a client

1. **Learn its handshake**: point the client at `agentbase acp` and read the adapter's log, noting the protocol version
   it asks for, the form of its `cwd`, and how it shows approvals and errors.
2. **Write a profile**, `src/acp/profiles/<id>.ts`, exporting a `ClientProfile`
   ([`src/acp/profiles/profile.ts`](../src/acp/profiles/profile.ts)): its `id`, an optional `preferredVersion`, its
   default `permissions` and a pure `normalizeCwd`. A profile is data and pure functions; it cannot reach the server.
3. **Register it** in `profiles` ([`src/acp/profiles/index.ts`](../src/acp/profiles/index.ts)). `--client` reads its
   values from that list.
4. **Document it** here, with a configuration example.

`src/acp/core/` does not change: [`boundary.test.ts`](../src/acp/core/boundary.test.ts) fails if the core imports a
profile or names a client.

## ADEs

An ADE is an app that runs on a machine. There is one list of them, [`ADES` in `src/ades/registry.ts`](../src/ades/registry.ts),
and `GET /ades` returns it, so the desktop app keeps no copy. Each entry has a `kind`, a zod enum:

- **`pair`**: an app installed on the machine as a service and paired with its desktop app by a link (today: [T3 Code](https://github.com/pingdotgg/t3code)
  and [Orca](https://github.com/stablyai/orca)).
  The desktop app's `install-ade` and `pair-ade` actions install the pinned version under its `prefix`, run it as a service,
  publish its port, and return a pairing link once. Its settings are its defaults in its folder, with a person's `ades.<name>` block
  over them ([configuration.md](configuration.md#service-ades-adesname)). Only providers that publish ports can serve one: E2B, Daytona, InstaBox,
  Agent37, boxd, Boat and Vercel. T3 Code's link opens in T3 Code. Orca does not open its own pairing links, so the desktop app
  shows Orca's link to paste into Orca's Settings → Remote Orca Servers → Add Server (the ADE's `pasteInto`).
- **`terminal`**: an app that runs in the machine's terminal, opened from this computer by `apps/ade` (today: Herdr and Amp). Its
  folder holds two shell commands: `install`, which runs before every open, and `launch`. See [`src/ades/terminal.ts`](../src/ades/terminal.ts).

A new ADE is a folder in `src/ades/<name>/` and one line in `ADES`. Its definition is checked by its zod schema when it loads, and
two ADEs with one name stop the server.
