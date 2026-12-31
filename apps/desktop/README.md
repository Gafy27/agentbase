# agentbase desktop

The desktop app is agentbase's menu-bar window. It is a small window, 380 pixels wide, with five sections: **Machines**,
**Agents**, **Repos**, **Providers** and **Tools**. Every action in it is a call to the local API, the same
`agentbase serve` process the CLI talks to, so anything you do here you can also do with `agentbase`.

![The desktop app: the machines list, one machine's page, and the tools tab](../../docs/images/hero.png)

This guide covers how to use it. The developer notes (build, tests, layout) are at the end.

## Before you start

1. **Run the server.** Once, `agentbase init`. Then keep `agentbase serve` running; it listens on `127.0.0.1:3000`.
   The header shows **connected** when the app reaches it, and **unreachable** when it does not.
2. **Same data folder as the CLI.** The app reads `config.json` from `$AGENTBASE_HOME`, else `~/.agentbase`. If the
   server reports *"not authorized: the server holds a different token"*, the app and the server use different folders.
3. **`agentbase` on the PATH.** Signing in to an agent and the terminal sessions run the `agentbase` command. `npm link` in
   the checkout puts it there.
4. **Optional: `desktop.json`** in the same folder. It holds two things, and each is only needed for its feature:

   ```json
   { "agentbaseRepo": "/absolute/path/to/agentbase" }
   ```

   `agentbaseRepo` lets the app open terminal ADEs (Herdr, Amp). The `cloud` block turns on cloud sign-in; see
   [Cloud](#cloud-optional).

## First run

1. **Providers** → **Connect** on a sandbox provider (say E2B) → paste its API key → **Save key**. The key is typed hidden,
   sent once and never shown again.
2. **Agents** → **Sign in** on Claude Code. A terminal opens and runs `agentbase login claude`, which sends your local
   login to the server, sealed. When it finishes, press **Done**.
3. **Machines** → **New machine** → a name, a provider and a size → **Create**. The sandbox itself is created when the
   first session needs it.
4. Open the machine and pair an ADE on it (see [ADEs on a machine](#ades-on-a-machine)).
5. Optional: **Repos** → **Connect** GitHub (sign in through your GitHub App, or paste a token), so sessions can clone private
   repositories.

## The sections

### Machines

The list shows each machine with its provider's logo and its state, **Running** or **Paused**. It refreshes every five
seconds. **New machine** takes:

- a **name**: lowercase letters, digits and hyphens, starting with a letter, up to 63 characters;
- a **provider**: the ones you have a key for, from the server;
- a **size**. Providers that offer fixed sizes show a list of vCPU and memory pairs. Providers with ranges show two
  boxes, one for vCPU and one for GB, with the allowed range in each. Fixed-size providers show none. Leave the size
  on *Provider default* to take the provider's own.

A machine's page shows its provider, its size, and its ADEs. Sandbox
machines have **Pause** and **Resume**; a paused sandbox also resumes when a session starts. **Delete machine** destroys
the sandbox at its provider first, then removes the record. If the provider cannot destroy it, the machine stays. If a service app (T3 Code, Orca) still lists the machine, the app says where to remove it in
that app.

### ADEs on a machine

An ADE is the tool you work in on top of a sandbox. There are two kinds.

**Service apps** (T3 Code and Orca today) are desktop apps that pair with a sandbox.

- **Install** installs the matching version of the app on this computer and pairs it with the machine. The row shows the
  app's version here. If that app is not installed on this computer, the row says *Not installed* and Install is off.
  The app never installs an older version over a newer one.
- The pairing link opens in the service app. If the browser cannot open it, a dialog shows the link with **Copy link**.
- Orca does not open links from the system. Its pairing dialog says where to paste the link in Orca (Settings → Remote
  Orca Servers → Add Server).
- Once paired, the row shows **Paired** with **Pair again**, which makes a new link without installing anything. Where the
  app opens its own links, there is also **Open**.

Pairing links are single-use. The app does not store or log them.

**Terminal ADEs** (Herdr and Amp) start in a terminal inside the app: **Open** on the row. They need `agentbaseRepo` in
`desktop.json`; without it, the page shows a notice and Open stays off.

### Agents

Lists Claude Code, Codex and Grok, each with a **Signed in** status or a **Sign in** button. Sign in runs
`agentbase login <agent>` in a terminal inside the app. The app never sees the login itself: the CLI reads it from this
computer and sends it to the server. **Cancel** closes the terminal; **Done** appears when the sign-in has finished.

### Repos

Lists the git forges the server knows: GitHub, GitLab and Bitbucket.

- **Connect** opens a form. Paste an access token (typed hidden). GitLab also asks for a base URL; leave it blank for
  gitlab.com.
- GitHub offers **Sign in with GitHub** first. It shows a code; **Open GitHub**, type the code there and approve your
  GitHub App, and the form finishes by itself. No token is pasted, and sessions get one that lasts eight hours and renews
  itself. The form asks for the App's Client ID when the server's `config.json` has none (`github.appClientId`). Setting up
  the App: [docs/connectors.md](../../docs/connectors.md#sign-in-with-a-github-app). **Use a token instead** gives the
  token form.
- A connected forge shows its account (for a sign-in, the GitHub login). It shows **Broken**, with the reason, when the
  saved token no longer works or a sign-in has ended; **Connect again** replaces it.

Tokens are scoped to what you choose when you create them. Use one scoped to the repositories you want sessions to
touch.

### Providers

Lists the sandbox providers the server supports: E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat and Vercel
Sandbox.

- **Connect** opens a key form. Providers with a key in several parts, like Vercel's team, project and token, get one
  box per part. The secret parts are hidden.
- **Remove** deletes the stored key. A provider with a key shows **Signed in**.

The app saves each key under the name `default`. To keep several keys for one provider (say a personal and a work
account), use the CLI: `agentbase provider add e2b work`, then pick it with `--connection work` when you create a machine.

### Tools

Lists the toolkits Composio offers, with their logos, and the ones you have connected first.

- Search by name or slug. The list shows the first 200 matches; search to narrow it.
- **Connect** enables the toolkit and opens Composio's approval page in your browser. Approve it there, then come back to
  the app. The list refreshes when the window regains focus, and the toolkit shows **Connected** once Composio has the
  connection. If the page does not open, the notice under the list has the link.

Each sandbox gets one MCP entry for these tools, with a session credential that expires and is renewed. The Composio key stays on the server.

## API tokens (cloud servers)

With a signed-in cloud server picked in the header, **API tokens** appears next to it. It lists that server's tokens, with
their scopes, when each was last used and when it expires. **New token** takes a name, the scopes and a lifetime (7, 30,
90 or 365 days, or never). The token is shown once, with **Copy token**; after **Done**, or after leaving the page, it
cannot be read again. A client sends it as `Authorization: Bearer <token>`. **Revoke**, then **Confirm**, ends a token.

The local server's tokens are made with the CLI: `agentbase token new <name>`.

## Cloud (optional)

The header has no cloud sign-in button. The app runs in local mode, and cloud mode is off until `desktop.json` has a `cloud` block:

```json
{ "agentbaseRepo": "/absolute/path/to/agentbase",
  "cloud": {
    "serverUrl": "https://agentbase-cloud-staging.example.workers.dev"
  } }
```

Sign-in is the cloud server's one login: the owner's password. The app shows a password field while the server is not signed in; the password is sent once to `serverUrl`'s `/auth/token` and is not stored. The server returns a session and a refresh token, and the refresh token is kept in the OS keychain. The same password signs in `agentbase login`. When a signed-in session exists, the header shows "cloud" and the app talks to the cloud server. **Sign out** returns to local mode. Local mode sends nothing to the cloud.
The `serverUrl` must be https.

## The tray and the window

- The menu-bar (tray) icon lists your machines and the API state. Picking a machine opens its page in the window.
- Opening the app again while it runs brings the window back.
- If the window's page crashes, the app reloads it and ends the page's terminals. After three crashes in a minute it stops
  reloading, so it never loops. A render error shows the message and a **Reload** button.
- Errors go to `desktop.log` in the data folder, which moves to `desktop.log.1` past 1 MB. Run the app from a terminal to
  see them live.

## Troubleshooting

| What you see | What to do |
|---|---|
| Header says **unreachable** | `agentbase serve` is not running, or it listens on another host or port. |
| *not authorized: the server holds a different token* | The app and the server use different data folders. Set the same `AGENTBASE_HOME` for both and restart `agentbase serve`. |
| Sign in does nothing or fails | The app cannot find `agentbase`. Run `npm link` in the checkout, then restart the app. |
| **Open** is off on a terminal ADE | Add `agentbaseRepo` to `desktop.json`. |
| **Install** is off, *Not installed* | The service app is not on this computer. Install it, then reopen the machine. |
| A forge shows **Broken** | Its token stopped working. Disconnect, then connect again with a new token. |
| A tool stays unconnected after approving | Reopen the Composio link from the notice under the list, then come back to the app. |

## Development

Needs Node.js 22.18 or newer, and the Rust toolchain with the Tauri prerequisites for your OS.

```bash
npm install
npm run tauri dev       # the app, with the web views hot-reloading
npm run build           # typecheck and build the web views
npm test                # API client and schema tests (node:test)
cd src-tauri && cargo check
npm run bundle:linux    # stages the server and builds the Linux bundles
```

**Where things are.** One file per section in `src/views/` (`Machines.tsx`, `Agents.tsx`, `Repositories.tsx`,
`Providers.tsx`, `Tools.tsx`). Shared pieces are in `src/components/ui.tsx`. `src/tauri.ts` is the only file that calls
the Rust shell. `src/api/client.ts` is the API client, and `src/schemas.ts` checks every reply, value and file the app reads.
The look is set by the tokens at the top of `src/styles.css`: black, hairline grids, square corners, mono type and one
purple accent.

**Service apps** live at the repository root in `src/ades`: the shared machinery is `core.ts`, each app is a folder
(`t3`, `orca`, and the terminal ones `herdr` and `amp`), and `registry.ts` lists them. Each app's numbers are in
`config.json` under `ades`, with defaults in `src/config.ts`. Adding one is a folder, its config block, and a line in
the registry. The app list here comes from the server, so a new app shows up with no change to the desktop code.

**How it is built**

- **The webview never holds the app's own tokens.** The Rust shell reads `config.json` and adds the token to each request,
  and it keeps the sign-in tokens. The one token the page sees is an API token you have just created, to show it once.
- **No duplicated registries.** Providers, agents, forges and ADEs come from the API. The few names and timings the app
  needs are in `src/constants.ts`. The dev port is read from `src-tauri/tauri.conf.json`. The shell's host and port
  defaults repeat the server's, because `init` writes only the token and the sealing key.
- **Keys and tokens** are typed into hidden fields, cleared from the form before the request is sent, and never shown again.
- **Logos** are in `src/assets/logos`: the agent marks from the Lobe icon set (MIT), GitHub, GitLab and Bitbucket from
  Simple Icons (CC0), and the sandbox providers' own marks (see NOTICE). A provider with no logo file shows its name alone.
- **Terminal keys** go to a writer thread, so a program that stops reading its input cannot freeze the app.

**Not built yet**

- Chat, and the agent sessions it used: removed from the app.
- T3 Code on Daytona and Freestyle: they cannot publish a port here. Daytona publishes a port without a token only for a
  public sandbox, which agentbase does not make; Freestyle publishes one only under a domain the account verifies in its
  own DNS. The apps refuse these providers by name. E2B and InstaBox publish a port.
- T3 Code's local proxy (keeps a sandbox with T3 Code open asleep): not built. With T3 Code open, InstaBox counts the open
  connection as use, so the sandbox does not sleep until it closes.
- The T3 Code ACP card: removed from the app; `agentbase acp` still works from the CLI.
- Packaged installers: `tauri build` produces them, not yet checked.
