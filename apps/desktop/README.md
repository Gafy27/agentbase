# agentbase desktop

A menu-bar app for agentbase: a small window from the tray, with four tabs. It is a client of the local API (`src/api/server.ts`).

```
npm install
npm run tauri dev       # the app, with the web views hot-reloading
npm run build           # typecheck and build the web views
npm test                # API client and schema tests (node:test)
cd src-tauri && cargo check
```

Needs the agentbase server set up and running (`agentbase init`, `agentbase serve`), Node 22.18+, and the Tauri prerequisites for your
OS. The app reads `config.json` from the same data directory as the CLI: `$AGENTBASE_HOME`, else `~/.agentbase`.

## Installers

`npx tauri build` (in this folder) builds the installers for the OS it runs on, under
`src-tauri/target/release/bundle/`. Each OS builds only its own, so the
[Desktop installers](../../.github/workflows/desktop-installers.yml) workflow builds all of them on GitHub's runners and
keeps them as artifacts. It runs by hand and on pull requests that touch the app; it publishes no release.

| OS | Built | Notes |
|----|-------|-------|
| Linux x64 | `.deb`, `.rpm`, `.AppImage` | The `.deb` needs `libwebkit2gtk-4.1-0`, `libgtk-3-0` and `libayatana-appindicator3-1` |
| macOS Apple Silicon | `.app`, `.dmg` (`--target aarch64-apple-darwin`) | Unsigned and not notarized: Gatekeeper blocks the first open. Right-click > Open, or `xattr -dr com.apple.quarantine /Applications/agentbase.app` |
| macOS Intel | `.app`, `.dmg` (`--target x86_64-apple-darwin`) | Same as above |
| Windows x64 | `.msi`, NSIS `-setup.exe` | Unsigned: SmartScreen warns until you choose More info > Run anyway. Needs WebView2, which Windows 10 and 11 have; the setup.exe installs it if missing |

To build on your own computer you need, besides Node 22.18+:

- Rust 1.92 or newer (`rustup`); the locked Tauri crates need it.
- The root package's dependencies (`npm ci --ignore-scripts` at the repository root), because the views import `apps/ade`.
- Linux: `libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`
  (add `rpm` for the `.rpm`).
- macOS: the Xcode command line tools. Windows: the Visual Studio C++ build tools.

The icons in `src-tauri/icons` are made from `icon.png` with `npx tauri icon`.

## Screens

- **Machines**: the list, with each one's provider logo and status (Running or Paused), with Pause and Resume on its page. Open one for its status, its ADEs, or Delete. New
  machine: a name, a provider, and a size the provider allows.
- **Apps to pair** (on a machine's page): each service app in `src/ades/registry.ts`, today T3 Code. **Install** installs the version of the
  desktop app on this computer, never a downgrade (a newer app on the machine is only paired), then pairs. **Pair again** makes a new link
  without installing or restarting. The link is shown once in a dialog with a copy button; the app does not store or log it. Deleting a
  machine paired with an app says where that app still lists it. The agents the app runs on the machine (T3's Claude and Codex) are signed
  in with the logins under **Agents**, kept in step at each install, pairing, session, turn and new sign-in (`src/ades/logins.ts`). A key
  or a home set in the app's own provider settings wins over them.
- **Agents**: the agents the server lists (`GET /agents`): Claude Code, Codex and Grok today. Signed in, or Sign in, which runs
  `agentbase login <agent>` in a terminal.
- **Repos**: the git forges the server lists (`GET /connectors`, those with `git: true`): GitHub, GitLab and Bitbucket today. Connect
  (a token, hidden, plus any field the forge asks for), with the account shown; Disconnect.
- **Providers**: the sandbox providers the server lists (`GET /sandbox-providers`). Connect opens a key form (hidden, one field per key
  part); Remove.
- **ADEs** (on a machine's page): each ADE in `apps/ade/ades.ts` (Herdr, Ampcode). Open installs it on the machine if needed and starts it in
  a terminal. Opening one needs `desktop.json` in the data directory with `{ "agentbaseRepo": "/absolute/path/to/agentbase" }`.

## Service apps (src/ades)

A service app runs on the machine as a unit on a fixed port and pairs with this app. The shared machinery is `src/ades/core.ts`: install a
pinned version under `prefix`, link it onto PATH, run the unit (it restarts only when the app's probe says it is idle), publish the port,
and make the pairing link. An app's own facts are in its folder (`src/ades/<name>/index.ts`). Its numbers (prefix, binary link, unit, port,
work directory, probe directory, releases, pairing label, timeouts) are in `config.json` under `ades`, with defaults in `src/config.ts`.

Adding an app: a folder with its artifact, probe, launch and pairing commands and link format, its config block, and one line in
`src/ades/registry.ts`.

## How it is built

- **The webview never holds the token.** The Rust shell reads `config.json` and adds the token to each request.
- **zod checks** every reply from the API, every value from the shell, and `desktop.json`.
- **No duplicated registries.** Providers, agents and forges come from the API, so one added to the server shows up here with no
  change. The few names and timings the app needs are in `src/constants.ts`. The ADEs are `apps/ade/ades.ts`. The dev port is read from
  `src-tauri/tauri.conf.json`. The shell's host and port defaults repeat the server's, because `init` writes only the token and seal key.
- **Logos** are in `src/assets/logos`: the agent marks from the Lobe icon set (MIT), GitHub, GitLab and Bitbucket from Simple Icons (CC0),
  and the sandbox providers' own marks (see NOTICE). A provider with no logo file shows its name alone.
- Keys and tokens are typed into hidden fields, cleared from the form before the request is awaited, and never shown again.

## Not built yet

- Chat, and the agent sessions it used: removed from the app.
- T3 Code on Daytona and Freestyle: they cannot publish a port here. Daytona publishes a port without a token only for a public sandbox,
  which agentbase does not make; Freestyle publishes one only under a domain the account verifies in its own DNS. The apps refuse these
  providers by name. E2B and InstaBox publish a port.
- T3 Code's local proxy (keeps a sandbox with T3 Code open asleep): not built. With T3 Code open, InstaBox counts the open connection as
  use, so the sandbox does not sleep until it closes.
- The T3 Code ACP card: removed from the app; `agentbase acp` still works from the CLI.
- Signed installers and auto-update: the installers are unsigned, and the app does not update itself.
