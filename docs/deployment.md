# Deployment

agentbase is meant to run on the computer you work from, next to the CLI. "Deploying" it means building it, keeping
`agentbase serve` running, and, if you use tools from Composio, its key in the environment (see the Composio section).

## Build and install

From a checkout:

```bash
npm ci
npm run build        # compiles to dist/ and copies the image recipe and agent templates
npm link             # or: npm pack && npm install -g ./agentbase-*.tgz
```

`npm pack` produces a tarball with `dist/`, `image/`, the README, LICENSE and NOTICE; installing it globally
gives the same `agentbase` command. During development you can skip the build and run the sources directly with
`npm run cli -- <command>` and `npm start` (Node 22.18+ runs the TypeScript as is).

## Linux package (no checkout, no root)

`scripts/package-linux.sh` builds `release/agentbase-<version>-linux-x64.tar.gz`: the CLI and server with their production
dependencies, a Node runtime, and `install.sh`. On a computer that has only the package:

```bash
tar -xzf agentbase-<version>-linux-x64.tar.gz
cd agentbase-<version>-linux-x64
./install.sh
```

`install.sh` puts the program in `~/.local/share/agentbase`, the `agentbase` command in `~/.local/bin`, and a systemd user
service that starts the server at login and restarts it if it stops. Running it again upgrades. `uninstall.sh` removes the
program and the service and keeps `~/.agentbase`; `uninstall.sh --purge` deletes that too. The first start runs `agentbase
init` when there is no config yet.

For a system-wide install on Debian or Ubuntu, `scripts/package-deb.sh` builds `release/agentbase-server_<version>_amd64.deb`:

```bash
sudo apt install ./agentbase-server_<version>_amd64.deb
```

It puts the command in `/usr/bin` and the program in `/opt/agentbase`, and enables the server for every user at their next
login. Removing the package stops it; `apt purge` leaves each user's `~/.agentbase` alone. Use either the `.deb` or
`install.sh` on a machine, not both: both define the same user service.

## Windows package (no administrator rights)

`scripts/package-windows.sh` builds `release/agentbase-<version>-win-x64.zip`: the CLI and server, the official Node.js
Windows runtime for the same Node version (checked against Node's SHA-256 sums), and the install scripts. On the computer:

1. Unzip it.
2. Run `install.cmd`.

`install.cmd` puts the program in `%LOCALAPPDATA%\Programs\agentbase-server`, adds its `bin` folder to the user PATH, and creates a
scheduled task that starts the server at logon. The task restarts the server a minute after a failure, up to 999 times. The
data folder `%USERPROFILE%\.agentbase` is kept by upgrades. `uninstall.cmd` removes the program, the task and the PATH entry;
`uninstall.cmd -Purge` deletes the data folder too.

## Run the server as a service

### Linux (systemd user unit)

`~/.config/systemd/user/agentbase.service`:

```ini
[Unit]
Description=agentbase server
After=network-online.target

[Service]
ExecStart=%h/.npm-global/bin/agentbase serve
# Environment=AGENTBASE_HOME=%h/.agentbase
Restart=on-failure

[Install]
WantedBy=default.target
```

Use the path `command -v agentbase` prints in `ExecStart`. Then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now agentbase
journalctl --user -u agentbase -f
loginctl enable-linger "$USER"   # keep it running after you log out
```

### macOS (launchd)

`~/Library/LaunchAgents/dev.agentbase.serve.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.agentbase.serve</string>
  <key>ProgramArguments</key>
  <array><string>/usr/local/bin/agentbase</string><string>serve</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/tmp/agentbase.log</string>
  <key>StandardOutPath</key><string>/tmp/agentbase.log</string>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/dev.agentbase.serve.plist
```

The server stops cleanly on SIGTERM: it finishes in-flight requests and closes the database. Headless turns that were
running continue when it starts again.

## The Composio key

Tools come from Composio, and the control plane calls it. Give the server its key in the environment it starts with:

```bash
COMPOSIO_API_KEY=… agentbase serve
```

The key is read from the environment only. It is not in `config.json`, not on a command line a sandbox sees, and not in a
sandbox. Sandboxes reach Composio through their session's MCP URL, so nothing needs to be exposed for tools. See
[composio.md](composio.md).

## Upgrading

```bash
git pull
npm ci
npm run build
systemctl --user restart agentbase    # or relaunch however you run it
```

The database schema is applied when the server opens it. If an upgrade changes the agent CLI versions in
`image/Dockerfile`, each provider account builds the new base image once, on the next session.
