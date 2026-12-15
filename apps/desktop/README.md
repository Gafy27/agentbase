# agentbase desktop

A menu-bar app for agentbase. It does what the `agentbase` CLI does, with a window and a tray icon. It is a client of the local API
(`src/api/server.ts`) and changes nothing in the server, the CLI or the database.

```
npm install
npm run tauri dev       # the app, with the web views hot-reloading
npm run build           # typecheck and build the web views
npm test                # API client, SSE parser and schema tests (node:test, fake server)
npm run typecheck       # tsc
cd src-tauri && cargo check
```

Needs the agentbase server set up (`agentbase init`, which writes `~/.agentbase/config.json`), Node 22.18+, and the Tauri prerequisites for
your OS (on Linux: WebKitGTK 4.1, GTK 3 and libayatana-appindicator; see tauri.app).

## How it is built

- **The webview never holds the token.** The Rust shell reads `config.json`, adds the owner's token to each request, and returns the
  reply. The webview sends a method and a path (`api_call`), and only the shell calls the API.
- **Streams** (chat events) are read by the shell and sent to the webview as chunks. The webview parses the server-sent frames.
- **Terminals** (ADE and sign-in) run in a pseudo-terminal the shell owns. The webview picks each terminal's id, so no early output is lost.
- **zod checks** every reply from the API, every value from the shell, and `desktop.json`. A value that does not match is an error shown on
  screen, never used.
- **Few hardcoded values.** Names, providers, agents and event names are in `src/constants.ts`. The ADEs are the records in
  `apps/ade/ades.ts`, imported as they are, so the app and `apps/ade` cannot disagree. The dev port is read from `src-tauri/tauri.conf.json`
  (`devUrl`). The host and port are read from `config.json` by the shell; when the file leaves them out, the shell uses the server's
  defaults, which `src-tauri/src/config.rs` repeats because `init` writes only the token and the seal key. The provider and agent lists
  repeat the server's registries (`src/sandbox/index.ts`, `src/agents/registry.ts`); a server route that returns them would remove the copy.
- **Keys** are typed into password fields, cleared from the form before the request is awaited, and never shown again.

## Screens

- **Machines**: the list, with each machine's state (Ready or Paused) and size, and its sessions. New machine: name, provider, size, or
  a device (its token is shown once). Delete.
- **Providers**: which sandbox providers have a key. Add a key (hidden), or remove one.
- **Agents**: Sign in runs `agentbase login <agent>` in a terminal, which sends the login to the API. Codex also takes an API key.
- **Repositories**: GitHub and Bitbucket. Each connection's account and whether it works. Connect (the token is hidden) and disconnect.
- **Chat**: start an agent session on a machine (optionally a repository URL), send turns, and see the events stream in. A tool call
  that needs approval shows Allow and Deny. Stop ends the turn; End session ends the session.
- **ADEs**: each ADE in `apps/ade/ades.ts` (Herdr, Ampcode) runs `apps/ade` in a terminal: it installs the ADE on the machine and starts
  it. T3 Code shows the ACP card to add in T3 Code (executable, arguments and profile), since T3 Code connects to `agentbase acp` itself.
- **Status**: API reachability, the address, whether a token was found (the value is never shown), and each machine's state.
- **Tray**: the API state and each machine's state. Picking a machine opens it in the Machines view. Closing the window hides it; Quit ends the app.

## Setup for the ADE terminals

The ADE terminals need the agentbase source folder, which the app cannot find on its own. Create `~/.agentbase/desktop.json`:

```json
{ "agentbaseRepo": "/absolute/path/to/agentbase" }
```

## Not built yet

- **Start, pause and resume a machine.** The API has no routes for them. A session starts a paused machine when it is used, and the
  Machines view says so. Add the routes to the server first.
- **Bots.** The API has no bot routes and the CLI has no bot commands in this version (README describes them; `src/cli/main.ts` does
  not have them). Chat starts a session on a machine instead.
- **Sign-in state after a restart.** The API has no route that lists logins, so the Agents view shows only the logins made from this
  window. Its expiry shows only when the sign-in was made here.
- **Sandbox sizes and sleep settings** beyond what a machine record holds.
- **Approvals for anything but tool calls**, and changing a session's model from Chat.
- **Stopping a single ADE or pausing it** from the app (`apps/ade` has `down`).
- **The Herdr installer's SHA-256 check**, which `apps/ade` also lacks.
- **Packaged installers.** `tauri build` produces them, but this was only checked with `cargo check`.
- **inspo/instaADE** was not in the repository, so its menu-bar structure and "Open in" flow were not used as a model. Its
  package versions were not matched; the versions here follow the root `package.json` where it names the same package.

## What was verified, and what was not

Verified here: `tsc` passes, 17 tests pass (the API client against a fake server, the SSE parser, and the schemas), `vite build` succeeds,
and `cargo check` passes on the Rust shell with no warnings.

Not verified (test these by hand):
- The window and tray on a real desktop: the tray menu, picking a machine, closing to the menu bar, Quit.
- Creating, listing and deleting a real machine against a running server with a real provider key.
- Adding a provider key, and that the key does not appear anywhere in the UI afterward.
- A subscription sign-in through the terminal (`agentbase login claude`), and a Codex API key.
- Connecting GitHub or Bitbucket with a real token.
- A chat turn that streams events, and an approval answered Allow and Deny.
- Herdr opened on a real sandbox from the ADE terminal, over the pty path. The SSH path in `apps/ade` has not been run live.
- T3 Code connected to the ACP card.
