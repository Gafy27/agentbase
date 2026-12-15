# Deployment

agentbase is meant to run on the computer you work from, next to the CLI. "Deploying" it means building it, keeping
`agentbase serve` running, and, if you use gateway connectors from cloud sandboxes, exposing the gateway.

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

## Exposing the gateway

Git forges and agent logins reach sandboxes directly and need nothing exposed. The **Firecrawl** and **MCP**
connectors work through the gateway, so a cloud sandbox must be able to reach it. Their default addresses
(`http://firecrawl.localhost:3001`, `http://mcp.localhost:3001`) only resolve on your computer.

To use them from cloud sandboxes:

1. Give each connector a public hostname that forwards to the gateway port, keeping the `Host` header: the
   gateway picks the connector by host. With [Caddy](https://caddyserver.com) on a server that reaches your computer
   (or on it, with a tunnel such as Cloudflare Tunnel or Tailscale Funnel in front):

   ```
   firecrawl.gw.example.com, mcp.gw.example.com {
     reverse_proxy 127.0.0.1:3001
   }
   ```

2. Set the public URLs in `config.json` and restart:

   ```json
   {
     "connectors": {
       "AGENTBASE_FIRECRAWL_URL": "https://firecrawl.gw.example.com",
       "AGENTBASE_MCP_URL": "https://mcp.gw.example.com"
     }
   }
   ```

Expose **only the gateway**, never the API port: the gateway accepts only per-session placeholders on the routes each
connector allows, while the API accepts the master token. If the reverse proxy runs on another host, set `host` to an
address it can reach (for example a Tailscale IP) rather than `0.0.0.0`, and note that `host` applies to both ports;
firewall the API port.

## Upgrading

```bash
git pull
npm ci
npm run build
systemctl --user restart agentbase    # or relaunch however you run it
```

The database schema is applied when the server opens it. If an upgrade changes the agent CLI versions in
`image/Dockerfile`, each provider account builds the new base image once, on the next session.
