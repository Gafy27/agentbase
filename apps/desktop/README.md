# agentbase desktop

A menu-bar app for agentbase: a small window from the tray, with four tabs. It is a client of the local API (`src/api/server.ts`).

```
npm install
npm run tauri dev       # the app, with the web views hot-reloading
npm run build           # typecheck and build the web views
npm test                # API client and schema tests (node:test)
cd src-tauri && cargo check
```

Needs the agentbase server set up (`agentbase init`, which writes `~/.agentbase/config.json`), Node 22.18+, and the Tauri prerequisites for
your OS.

## Screens

- **Machines**: the list, with each one's provider logo and status (Ready or Paused). Open one for its status, its ADEs, or Delete. New
  machine: a name, a provider, and a size the provider allows.
- **Agents**: Claude Code, Codex and Grok. Signed in, or Sign in, which runs `agentbase login <agent>` in a terminal.
- **Repos**: GitHub and Bitbucket. Connect (a token, hidden), with the account shown; Disconnect.
- **Providers**: the sandbox providers. Connect opens a key form (hidden); Remove.
- **ADEs** (on a machine's page): each ADE in `apps/ade/ades.ts` (Herdr, Ampcode). Open installs it on the machine if needed and starts it in
  a terminal. Opening one needs `~/.agentbase/desktop.json` with `{ "agentbaseRepo": "/absolute/path/to/agentbase" }`.

## How it is built

- **The webview never holds the token.** The Rust shell reads `config.json` and adds the token to each request.
- **zod checks** every reply from the API, every value from the shell, and `desktop.json`.
- **Few hardcoded values.** Names are in `src/constants.ts`. The ADEs are `apps/ade/ades.ts`. The dev port is read from
  `src-tauri/tauri.conf.json`. The shell's host and port defaults repeat the server's, because `init` writes only the token and seal key.
- **Logos** are in `src/assets/logos`: the agent marks from the Lobe icon set (MIT), GitHub and Bitbucket from Simple Icons (CC0), and the
  sandbox providers' marks as they are in `inspo/vmbridge`.
- Keys and tokens are typed into hidden fields, cleared from the form before the request is awaited, and never shown again.

## Not built yet

- Start, pause and resume a sandbox: the API has no routes for them.
- Chat, and the agent sessions it used: removed from the app.
- T3 Code pairing: needs a port on the machine that this computer can reach. agentbase has no such path yet.
- The T3 Code ACP card: removed from the app; `agentbase acp` still works from the CLI.
- Packaged installers: `tauri build` produces them, not yet checked.
