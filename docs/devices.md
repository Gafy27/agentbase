# Devices (experimental)

A device machine is one of your own computers registered with agentbase instead of a cloud sandbox. Registration and
the daemon work today; **sessions are not yet routed to devices**, so `agentbase claude <device>` and ACP refuse a device
machine with a clear message.

## Register a device

On the computer running `agentbase serve`:

```bash
agentbase machines create laptop --provider device
```

This prints a device token once. Only its SHA-256 is stored; if you lose it, delete the machine and create it again.

## Run the daemon

On the device:

```bash
agentbase daemon --token <token> --server http://<server-host>:3000
# or
AGENTBASE_DEVICE_TOKEN=<token> agentbase daemon --server http://<server-host>:3000
```

Without `--server`, the daemon uses the address in the device's own `config.json`, or `http://127.0.0.1:3000`.

The daemon dials out only. It long-polls `POST /device/poll` (`timeouts.devicePollSeconds`), runs each command it
receives with `sh -c`, and posts the output to `POST /device/result`. It holds no model credential. A refused token
stops it; any other failure is logged and retried.

To reach a server on another computer, the server must listen on an address the device can reach. See
[self-hosting.md](self-hosting.md) before you change `host`.

## Status

| Part | State |
|---|---|
| `machines create --provider device`, token shown once, hashed | Done |
| Daemon long-poll, run, result | Done |
| Interactive and headless sessions on a device | Not wired |

Code: [`src/api/device.ts`](../src/api/device.ts), [`src/cli/daemon.ts`](../src/cli/daemon.ts).
