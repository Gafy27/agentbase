# Sandbox providers

A machine runs in a sandbox at one of these providers, in your own account. You add a key with
`agentbase provider add <provider> [name]`; it is checked with one read-only call, sealed, and stored.

| Provider | `--provider` | Sizes (vCPU × GiB) | Default size | Idle timeout (min) | Terminal | Key |
|---|---|---|---|---|---|---|
| [E2B](https://e2b.dev) | `e2b` | 2×4, 4×8 | template's own | 1–1440 | pty | API key |
| [Daytona](https://daytona.io) | `daytona` | 1–4 vCPU, 1–8 GiB | 1×1 | ≥1 | pty | API key |
| InstaBox | `instabox` | 2×4, 4×8, 8×16 | 4×8 | 5–30 | ssh | API key |
| [SandboxPlease](https://sandboxplease.com) → InstaBox | `sandboxplease` | 1×2, 2×4, 8×16 | 2×4 | 5–1440 | headless only | SandboxPlease key (`sp-v1-…`) |
| [Freestyle](https://freestyle.sh) | `freestyle` | 1–32 vCPU, 1–64 GiB | image's own | ≥1 | headless only | API key |
| [Agent37](https://agent37.com) | `agent37` | 2×4, 4×8, 4×16, 4×32 | image's own | ≥1 | headless only | API key |
| [boxd](https://boxd.sh) | `boxd` | 1×4, 2×8, 4×16, 8×32 | image's own | ≥1 | pty | API key |
| [Boat](https://boat.dev) | `boat` | 2×4, 4×8, 8×16, 16×32 | image's own | ≥1 | ssh | API key |
| [Vercel Sandbox](https://vercel.com/docs/sandbox) | `vercel` | 1×2, then 2–32 vCPU in steps of 2, 2 GiB each | image's own | ≥1 | headless only | team ID, project ID, token |

- **Terminal** is how `agentbase claude <machine>` attaches: **pty**, a terminal the server relays over a websocket;
  **ssh**, SSH to the sandbox with a key the CLI generates: InstaBox signs it a short-lived certificate, and Boat authorizes the key
  on the sandbox (it stays there until the sandbox stops). **Headless only** providers run agents through [ACP](acp.md) but have no
  interactive terminal yet.
- Sizes are each provider's own; `sandbox.sizes` and `sandbox.defaultSizes` in config.json override them ([configuration.md](configuration.md#sandbox-providers)).
- **SandboxPlease** runs sandboxes on InstaBox through SandboxPlease's API, billed per second from prepaid credits, with no InstaBox
  subscription. Routing is pinned to InstaBox with fallbacks off. It has no SSH or terminal endpoint, so its machines run headless
  only. Its snapshots (the base image) expire after seven days; the next machine built after that rebuilds the base image.
  Machine tags and image names are kept in agentbase's database (`sandbox_labels`), since SandboxPlease keeps neither on a sandbox.
- **Idle timeout** (`--timeout-minutes`, default `sandbox.idleMinutes`, 10) is how long the sandbox runs unused before the server pauses
  it, on every provider: no turn running, no terminal output, no ADE events ([architecture.md](architecture.md#machines-and-sandboxes)).
  Each provider also gets a hard lifetime (`timeouts.safetyNetMinutes`).
- The **base image** is built on your account the first time it is needed (a few minutes, once per account). See
  [architecture.md](architecture.md#machines-and-sandboxes).
- Non-secret provider settings (API endpoints, templates, regions) are in [configuration.md](configuration.md#sandbox-providers).

The sizes come from each provider's folder and are served by `GET /sandbox-providers`, so the CLI and the desktop app
offer only valid sizes.

## Several keys for one provider

```bash
agentbase provider add e2b personal
agentbase provider add e2b work
agentbase machines create big --provider e2b --cpu 4 --memory-gib 8 --connection work
```

Without `--connection`, a machine uses the key named `default`.

## Adding a provider

A provider is one folder under `src/sandbox/<name>/` and one line in `SANDBOX_LIST`
([`src/sandbox/index.ts`](../src/sandbox/index.ts)). Nothing else in the code names a provider.

1. **Write the driver**, `src/sandbox/<name>/driver.ts`. It implements `Driver`
   ([`src/sandbox/adapter.ts`](../src/sandbox/adapter.ts)) with the provider's SDK or HTTP API:
   - `create`, `suspend`, `resume`, `destroy`: lifecycle. Tag each sandbox with `TAG` and the machine id.
   - `list`: every sandbox with its tags, so the server can find a machine's sandbox and its state.
   - `exec`: run a shell command to completion and return stdout. Everything else (detached processes, logs,
     kills) is built on it.
   - `isGone`: recognize the provider's "no such sandbox" error.
   - `hasImage` / `buildImage`: whether the base image exists on the account, and building it from its RUN steps
     (`runSteps` in [`src/sandbox/provision.ts`](../src/sandbox/provision.ts)) or from [`image/Dockerfile`](../image/Dockerfile).
   - Optional: `openPty` (pty terminal), `sshCredentials` (ssh terminal), `publishPort` (service ADEs),
     `execAsRoot`, `sizedImages`, `dropsProcesses`.

   The driver takes the key it is given. It must not read keys from the environment.
2. **Write the provider**, `src/sandbox/<name>/index.ts`, exporting a `SandboxProvider`
   ([`src/sandbox/sandbox.ts`](../src/sandbox/sandbox.ts)): `name`, `supervisor` (`"systemd"` if the image runs
   systemd, else `"process"`), `limits` (sizes, defaults, timeout range), `driver`, a cheap read-only `check`
   for a key, and `keyFields` when the key has several parts.
3. **Register it**: add it to `SANDBOX_LIST`. The record schema, the API, the CLI help and the desktop app pick it up.
4. **Settings**: if it needs non-secret settings (an endpoint, a region), add a block with defaults to `Config` in
   [`src/config.ts`](../src/config.ts) and to [`config.example.json`](../config.example.json).
5. **Test it**: add unit tests beside the driver (the existing drivers' tests stub the SDK), then run the release check
   against a real account: `npm run release-check`. It asks for the key on the terminal, starts one sandbox from the
   base image, runs probes and destroys it.
