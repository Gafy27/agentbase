# Device sandboxes: run agents on your own computer

A computer you already have can run agent sessions. You install the `agentbase` command on it and start a small daemon. The daemon
only dials out to the service, so the computer needs no open ports and no model login.

## What you need

- A computer with Node.js 22 or newer and npm.
- The Claude Code CLI (`claude`) on its `PATH`. The daemon runs the harness there.
- Network access to `https://agentbase.rift.gripe` (the API) and to the model proxy.
- A device token. An owner or admin creates it (step 2 below).

## 1. Install the CLI on the computer

Online install:

```
curl -fsSL https://agentbase.rift.gripe/install.sh | sh
```

The installer downloads the CLI package from the service, so the computer needs network access to it. No offline bundle is published.

Check it with `agentbase --version`. If another `agentbase` comes first on `PATH`, the installer warns you. Remove the old one.

## 2. Register the device (on a logged-in machine)

```
agentbase login
agentbase machines create <name> --provider device
```

The command prints a token once. Copy it now. The service keeps only its hash, so it cannot be shown again. The device is a machine:
one device per computer, and its sessions run on it through its daemon. To get a new token, remove the machine with
`agentbase machines delete <name>` and create it again.

## 3. Start the daemon on the computer

```
agentbase daemon --token <token>
```

It needs the service's address, which the installed package already has. Keep it running with a systemd user unit, saved as
`~/.config/systemd/user/agentbase-daemon.service`:

```
[Unit]
Description=agentbase device daemon

[Service]
ExecStart=/usr/bin/env agentbase daemon --token <token>
Restart=always

[Install]
WantedBy=default.target
```

Then run `systemctl --user enable --now agentbase-daemon`. Do not paste the token into shared logs or shared shell history.

Run the daemon as a dedicated OS user. It runs the agent as its own user, with that user's files and network, so this is not isolation.

## 4. Use it

A turn needs a model credential for the person sending it. Either:
- `agentbase login claude`, using your Claude subscription, or
- an owner or admin runs `agentbase model-key add anthropic` for the org.

Then choose the device, either as the default or per sandbox:

```
agentbase default-provider device
agentbase chat
```

Each device gets its own folder, `~/.agentbase/machines/<id>`, which is the `HOME` for that machine's sessions.

## When it fails

| Message | Cause and fix |
|---|---|
| `device <name> is offline` | The daemon is not running or cannot reach the service. Start it, or check the network. The session stays usable; send the message again. |
| `device's token was refused` | The token was removed or mistyped. Run `agentbase machines delete <name>`, then create the machine again. |
| `invalid request ... provider: Invalid option` | The service runs an old build. Ask the operator to deploy the release with device support. |
| `Claude Code is not installed: install it, then run login claude again` | The `claude` command is not on the computer's `PATH`. Install the Claude Code CLI there. This message comes from `agentbase login claude`. |
