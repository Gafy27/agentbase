# P4.1 CLI: login, apply, list, chat, stop

Status: draft (architecture pass 4, 2026-12-02). Not reviewed. No D is BINDING. Gates Q17–Q18 open.
Depends on: [P1.3](../phase-1/PHASE1_P1.3_SESSION_API.md), [P1.4](../phase-1/PHASE1_P1.4_USERS_AND_AUTH.md), [P3.3](../phase-3/PHASE3_P3.3_CREDENTIALS.md); research [CLI surfaces](indexing/CLI_SURFACES.md).

## Design explained

The CLI is a thin client of the P1.3 API. It holds no state except where to find the API and which API key to use. It has a small command set that covers v1 (owner, t477u, t483u, t496u). [pass 3]

| Command | What it does |
|---------|--------------|
| `login` | Signs the person in (or signs them up through the same browser page) and stores a CLI token (P1.4) |
| `logout` | Revokes that CLI token on the server and deletes it from the config file |
| `login claude` / `login codex` | Connects the signed-in user's Claude or ChatGPT plan once, using the vendor's own sign-in on the user's machine (P3.3). Requires `login` first |
| `agent apply <file>` | Validates and applies a spec; prints name, version number and version id |
| `agent list` | Lists the org's agents with their latest version |
| `sandbox apply <file>` | Creates or confirms a named sandbox record (id, provider, size, optional image and timeout); does not start the provider machine |
| `sandbox list` | Lists the org's named sandboxes and their state |
| `sandbox delete <id>` | Destroys the provider machine if it exists and removes the record; rejected while a session is still running or idle |
| `chat <agent>` | Starts a session and opens an interactive chat; with a session id, reconnects to an existing session |
| `stop <session>` | Stops the session and ends its harness process. The sandbox is destroyed only when no running or idle session remains, or when it is explicitly deleted (P1.3 D5, Q22) |

In a chat, the user types a line and presses enter. The CLI sends it as a message, then prints the stream: assistant text as it arrives, one short line per tool call and result, and a prompt again when the session goes idle. If the connection drops, the CLI reconnects with the last event id and continues where it stopped ([D3](#d3--reconnect-with-the-last-event-id)). Pressing Ctrl-C leaves the chat but keeps the session. The sandbox pauses only after every session on it is idle and the grace period has passed; `chat` with the session id comes back to it ([D2](#d2--ctrl-c-leaves-the-chat-stop-ends-the-session)). [pass 4]

## Context and scope

Omnara's CLI launches an agent from a YAML file and chats with it in the terminal; engrams' CLI creates a session, prints its logs and sends prompts to it ([Omnara README](https://github.com/omnara-ai/omnara), [engrams README](https://github.com/cortexapps/engrams)). The owner cut `attach`, `logs`, `send`, files and the machine shell from v1 (t477u).

## Goals and non-goals

**Goals**

- **G1 —** A developer goes from signup to a chat with a short command list. [pass 3]
- **G2 —** Losing the network during a chat loses nothing on screen. [pass 1]

**Non-goals**

- Output formats for scripts, `attach`, `logs`, `send`, `show`, files, a machine shell, org and key management.

## Decisions and rationale

### D1 — Configuration from the environment first

The CLI reads the API address from an environment variable, falling back to a config file in the user's config directory. A person authenticates with the CLI token written by `login`. An organization API key in the environment, when set, is used instead, so CI does not run as a person (P1.4 D6). The CLI never prints a key or a token. [pass 3]

### D2 — Ctrl-C leaves the chat; `stop` ends the session

Leaving and stopping are different actions, so neither happens by accident. `stop` ends the session and its harness process; it does not always destroy the sandbox (P1.3 D5). A second Ctrl-C while a turn is running does not cancel it in v1. See Q17. [pass 4]

### D3 — Reconnect with the last event id

The CLI remembers the last event id it printed and reconnects with it, with backoff. On `chat <session>` it replays the session's history from the start, then continues live. [pass 1]

### D4 — `login` signs the person in; `login claude` and `login codex` connect a plan

`login` (with no harness name) authenticates the person. It starts a loopback listener, opens the service login page, and exchanges the one-time callback code for a CLI token, which it stores in the config file (P1.4 D5). The same page can create an account. `logout` revokes the token on the server and removes it locally. A device-code flow is the alternative in P1.4 Q20, not the default. [pass 3]

`login claude` and `login codex` still connect a subscription plan, and they require a CLI token already in place. `login claude` runs Claude Code's `setup-token` if Claude Code is installed, otherwise asks the user to run it and paste the token. The CLI sends that token and does not write it to disk. `login codex` obtains a fresh ChatGPT login (a browser authorization-code plus PKCE flow, or Codex's own login into a temporary directory when that official client is what we use), uploads the tokens, and deletes any temporary files. Neither command reads the user's existing `~/.codex/auth.json` or Claude Code's own login files (P3.3 D3; [OpenComputer source notes](../phase-3/indexing/OPENCOMPUTER_SOURCE_NOTES.md)). The connected plan is stored under the signed-in user (P3.3 D2). [pass 3]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| Q17 | Ctrl-C leaves the chat and keeps the session (proposed), or Ctrl-C stops the session | Owner asked for chat and stop only (t477u) | D2 | Owner gate: A leave, explicit stop; B stop, ends the session and its process (P1.3 D5) |
| Q18 | Distribute the CLI as an npm package (proposed, if Q5 picks TypeScript) or as a single binary | Depends on Q5 | Packaging | Owner gate: A npm, needs Node; B single binary, adds a build step |

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-01 | draft | G1–G2, D1–D4, Q17–Q18 | First pass | Separate `attach`, `send` and `logs` commands, folded into `chat` to keep v1 minimal. `login` through a browser page served by the API, needs a web surface v1 does not have | owner, t475u (CLI first), t476u (chat with agents), t477u (minimal), t483u (CLI login); D1–D4 detail proposed by designer, not reviewed |
| 2 | 2026-12-02 | draft | D4 | Amendment: login matches P3.3 — fresh setup-token or ChatGPT login, never read the user's existing local credential files | Keeping `login codex` as a copy of `~/.codex/auth.json` | designer, t492u (OpenComputer source study); not reviewed |
| 3 | 2026-12-02 | draft | D1, D4, command table | Amendment: `login` and `logout` are user authentication (localhost browser handoff, P1.4); `login claude` and `login codex` require that and still connect a plan | Making device code the default CLI login (P1.4 Q20) | owner, t496u; designer, not reviewed |
| 4 | 2026-12-02 | draft | command table, D2 | Amendment: `sandbox apply`, `sandbox list` and `sandbox delete`; `stop` ends the session process and does not always destroy the machine | A shell into a shared sandbox (not in v1) | owner, t497u–t499u; designer, not reviewed |
| 5 | 2026-12-02 | draft | D1–D4, command table | Implemented in `src/cli/` with zod: one command table, config from the environment then the config file, no default API address, the P1.4 login routes (`/login`, `/token`, `/logout`), chat with reconnect from the last id. Not built: `login claude` and `login codex` (P3.3 Q13, Q14); the `sandbox` commands call P1.3 D7 routes the server does not serve yet | Default API address, a fallback config name per OS, and a separate client package | owner request: implement with zod, delete code, hardcoded values and dead logic; designer, not reviewed |
