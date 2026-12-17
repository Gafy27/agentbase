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
- **Cloud mode** (Upgrade to cloud in the header). The app starts in local mode. Upgrade opens the browser sign-in (GitHub or Google, PKCE)
  and the browser returns through the app's link scheme. The shell exchanges the code, keeps the refresh token in the OS keychain and the
  access token in memory, and sends API calls to the cloud server while signed in. Sign out deletes the keychain item and returns to local
  mode. Local mode sends nothing to the cloud. Cloud needs a `cloud` block in `desktop.json`:

  ```json
  { "agentbaseRepo": "/absolute/path/to/agentbase",
    "cloud": {
      "serverUrl": "https://agentbase.example.com",
      "supabaseUrl": "https://<project>.supabase.co",
      "publishableKey": "<the project's publishable key>",
      "scheme": "agentbase"
    } }
  ```

  `scheme` must match the deep-link scheme in `src-tauri/tauri.conf.json` (`plugins.deep-link.desktop.schemes`), and the redirect
  `<scheme>://auth/callback` must be on the Supabase project's allowed list. The URLs must be https. Without the block, Upgrade is off.
- **Logos** are in `src/assets/logos`: the agent marks from the Lobe icon set (MIT), GitHub, GitLab and Bitbucket from Simple Icons (CC0),
  and the sandbox providers' own marks (see NOTICE). A provider with no logo file shows its name alone.
- Keys and tokens are typed into hidden fields, cleared from the form before the request is awaited, and never shown again.
- **When something fails.** Opening the app again while it runs brings its window back. If the page's own process crashes, the shell
  ends the page's terminals and reloads it (on macOS and Linux; after three crashes in a minute it stops, so it never loops). A render
  error shows the error and a Reload button instead of a blank window. Terminal keys go to a writer thread, so a program that stops
  reading its input cannot freeze the app. Shell panics, page crashes and the page's uncaught errors go to `desktop.log` in the data
  folder (`~/.agentbase`, or `AGENTBASE_HOME`), which moves to `desktop.log.1` past 1 MB. Run the app from a terminal to see them live.

## Not built yet

- Chat, and the agent sessions it used: removed from the app.
- T3 Code on Daytona and Freestyle: they cannot publish a port here. Daytona publishes a port without a token only for a public sandbox,
  which agentbase does not make; Freestyle publishes one only under a domain the account verifies in its own DNS. The apps refuse these
  providers by name. E2B and InstaBox publish a port.
- T3 Code's local proxy (keeps a sandbox with T3 Code open asleep): not built. With T3 Code open, InstaBox counts the open connection as
  use, so the sandbox does not sleep until it closes.
- The T3 Code ACP card: removed from the app; `agentbase acp` still works from the CLI.
- Packaged installers: `tauri build` produces them, not yet checked.
