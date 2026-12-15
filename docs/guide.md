# Using agentbase

agentbase runs Claude Code in a cloud sandbox and lets you work with it from your terminal. The sandbox is in your own provider account (E2B, Daytona, InstaBox, Freestyle, Agent37, boxd or Boat), and the server that manages it runs on your computer.

## 1. Install

You need Node.js 22.18 or later, and npm. Linux with systemd or macOS is supported.

```bash
sh install.sh ./agentbase-0.1.0.tgz     # the tarball and this script, from the same folder
```

The installer:

- installs the `agentbase` command,
- creates your local token, sealing key and database in `~/.agentbase` (first install only),
- starts the server as a user service that comes back at login.

Check it:

```bash
agentbase --version
agentbase machines list          # "no machines yet" means the server is answering
```

## 2. Add a sandbox provider key

agentbase needs a key from one sandbox provider, from your own account there:

```bash
agentbase provider add e2b       # or daytona, instabox, freestyle, agent37, boxd, boat
```

The key is typed hidden and stored sealed on your computer. `agentbase provider list` shows the names and times, never the key. `agentbase provider remove <provider>` deletes it.

The first sandbox you create with that key builds the agentbase image in your account. This takes a few minutes; the session shows that it is building the base image. Later sandboxes start from it.

## 3. Connect your Claude subscription

Sign in to Claude Code on this computer once (run `claude` and log in). Then:

```bash
agentbase login claude
```

agentbase reads that login and stores it sealed. Sandboxes never receive the credential itself; they use a placeholder that the local proxy replaces.

## 4. Make a machine and use it

A machine is a named sandbox you can come back to:

```bash
agentbase machines create mybox --provider e2b
agentbase machines list
```

Start Claude Code in it, in your terminal:

```bash
agentbase claude mybox
agentbase claude mybox --repo https://github.com/you/project   # works in its own git worktree of that repo
```

Each run is its own session with its own conversation. To see earlier sessions and pick one up:

```bash
agentbase sessions mybox
agentbase claude mybox --resume <session-id>
```

Several sessions can run on one machine at the same time.

## 5. Stop and clean up

```bash
agentbase machines delete mybox  # removes the machine record
agentbase connect list           # connections (none are needed for the steps above)
```

## Where things live

| What | Where |
|---|---|
| Token, sealing key, database | `~/.agentbase/` (`config.json` is mode 0600) |
| Claude subscription and provider keys | sealed inside `~/.agentbase/` |
| Server logs (Linux) | `journalctl --user -u agentbase` |
| Server status | `systemctl --user status agentbase` (Linux); `launchctl print gui/$(id -u)/com.agentbase.server` (macOS) |

## Troubleshooting

- **`agentbase machines list` fails:** the server is not running. On Linux, run `systemctl --user status agentbase` and `journalctl --user -u agentbase -n 50`. Port 3000 or 3001 may be in use by another program.
- **`provider add` says the key is wrong:** check the key in your provider's dashboard. agentbase doesn't validate it until a sandbox is created.
- **A machine's first `agentbase claude` takes minutes:** that's the one-time image build. Watch for "building the base image".
- **`login claude` says the login is not in the expected form:** run `claude` on this computer to sign in again, then retry.

## Uninstall

```bash
systemctl --user disable --now agentbase      # Linux
npm uninstall -g agentbase
rm -rf ~/.agentbase                            # deletes your keys and data
```

## Status

This guide describes the commands as the CLI implements them. The sandbox and Claude steps have been checked against the code and the test suite, but not yet run end to end against a live provider account.
