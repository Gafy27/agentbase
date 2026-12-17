# Design: more ADEs in agentbase (Orca, Amp, Paradev, …), modeled on InstaADE

Status: **Phase 0 implemented** on branch `ade-registry`, with the terminal half of Phase 1 (Herdr and Amp moved onto the registry, not yet hardened). Phases 1 (hardening), 2, 3 and 4 are still design. See *Implementation status* at the end.
Author: drafted for Gabriel Varela, 2026-12-16.
Sources read remotely (no clone):
- agentbase: https://github.com/Gafy27/agentbase, default branch at commit 5a7b390780 (2026-12-16 12:14 ART).
- InstaADE: https://github.com/InsForge/instaADE (MIT), default branch `main`, last push 2026-12-13 22:58 ART.

Notes on certainty: **[read]** means I read it in the code or docs at the paths given. **[inferred]** means my reading of how things fit together. **[unverified]** means I could not check it from the repos (for example, how a third-party CLI behaves) and someone has to test it.

---

## 1. Goal

Let an agentbase machine (a sandbox at any supported provider) open in more ADEs than T3 Code, Herdr and Amp. Start with **Orca**, **Amp** and **Paradev**, and leave room for the rest of what InstaADE supports (**cmux, Paseo, Herdr / Herdr Desktop, Rex**). Each ADE should work **the way InstaADE does it for that ADE**: the same install method, launch path, SSH or pairing mechanism, idle probe and next-step UX. The changes are only what agentbase's different architecture needs: a self-hosted control plane, many providers, and short-lived SSH certificates instead of instabox tokens.

## 2. What agentbase has today

### 2.1 Overall shape [read]
- One self-hosted Node control plane (`agentbase serve`, SQLite, sealed secrets), a CLI, an ACP adapter, and a Tauri desktop app. See `README.md` and `docs/architecture.md`.
- Eight sandbox providers behind one `Driver` interface (`src/sandbox/adapter.ts`): E2B, Daytona, InstaBox, Freestyle, Agent37, boxd, Boat, Vercel.
- Three agents: Claude Code, Codex and Grok (`src/agents/registry.ts`, `AGENT_LIST`).
- "Every pluggable part is a folder plus one line in a registry" (`docs/architecture.md`, *Registries*). The API lists the registries (`GET /ades`, …), so the CLI and desktop keep no copy of their own.

### 2.2 agentbase already has **two separate ADE mechanisms**
1. **Service ADEs**, server side, today only T3 Code [read]
   - `src/ades/core.ts` defines `ServiceAdeDef`: `name`, `label`, `artifact(version)`, `binary`, `probe` + `probeRuntime` ("node"), `preload`, `startup`, `ready`, `publicReady`, `launch(svc)`, `pairing(svc)`, `parseCode`, `link`, `dpop`, `relay` and `desktopVersion`. The shared flows are `installService` and `pairService`. They install a pinned version under a prefix, run it as a systemd unit (or a `process` loop), restart it only while the probe says idle (`BUSY_MARK`), publish its port and return a one-time pairing link.
   - `src/ades/registry.ts` has `SERVICE_ADES = [t3]` ("Adding one is its folder and one line here").
   - `src/ades/t3/index.ts` holds the T3 facts. It explicitly carries legacy names from InstaBox (`legacy: { units: ["t3-instabox"], probeDirs: ["/usr/local/lib/instabox/activity.d"] }`), so this half was **ported from InstaADE's T3 support** [inferred from that comment and the near-identical design].
   - API (`src/api/server.ts` lines 269-274): `GET /ades`, `POST /machines/:id/install-ade` and `POST /machines/:id/pair-ade`. A machine records `paired_ades`.
   - Idle (`src/session/idle.ts`): `activityScript` runs each **paired** service ADE's probe (`activityLines`) and reads `{"busy", "seq"}`. Only service ADEs take part.
   - Logins (`src/ades/logins.ts`) and MCP (`src/ades/mcp.ts`) push the user's agent logins and tool config to machines with a paired ADE.
   - Only providers that publish ports can serve one (`docs/acp.md`, *Service ADEs*): E2B, InstaBox, Agent37, boxd, Boat, Vercel.
2. **Terminal ADEs**, a side module: Herdr and "Ampcode" [read]
   - `apps/ade/ades.ts`: an ADE is data, `{ name, label, install, launch }`, in `ADES`. It has Herdr (`curl -fsSL https://herdr.dev/install.sh | sh`, launch `herdr`) and Amp (`curl -fsSL https://ampcode.com/install.sh | bash`, launch `amp`, PATH `$HOME/.amp/bin:$HOME/.local/bin`).
   - `apps/ade/cli.ts`: `ade ades | machines | open <machine> --ade <name> | down <machine>`. `open` resumes, runs `install` every time, then `openTerminal`.
   - `apps/ade/terminal.ts`: on a provider with `sshCredentials`, it runs `ssh -t` with an **ephemeral key and certificate** in a 0700 run dir, `StrictHostKeyChecking=yes` against the provider's CA line, and the launch as the remote command. On a provider with `openPty`, it uses the pty. Anything else is refused.
   - The desktop app (`apps/desktop/src/views/Machines.tsx`) imports `ADES` straight from `apps/ade/ades.ts`. Its **Open** spawns `node apps/ade/cli.ts open <machine> --ade <name>` in an embedded `Terminal`, a Tauri pty (`apps/desktop/src-tauri/src/pty.rs`). This needs `desktop.json` with the source folder.
   - `apps/ade/README.md` lists what is "Not done yet": "Herdr's installer runs without the SHA-256 check that instaADE does", no resize, only the E2B pty path tested live, and the SSH path never run.

### 2.3 Provider capabilities that matter for ADEs [read]
From the driver files:

| Provider | `sshCredentials` | `openPty` | `publishPort` |
|---|---|---|---|
| InstaBox | yes | – | yes |
| E2B | – | yes | yes |
| boxd | – | yes | yes |
| Daytona | – | yes | – |
| Agent37, Boat, Vercel | – | – | yes |
| Freestyle | – | – | – |

SSH in agentbase is a **short-lived SSH certificate for a public key** (`SshCredentials`: host, port, username, certificate, knownHostsLine in `src/sandbox/attach.ts`). It is not a long-lived bearer token like instabox's. Only **InstaBox** issues one today.

The base image (`image/Dockerfile`, node:22-bookworm-slim) installs bash, git, curl, jq, ripgrep, tmux, gh and the agent CLIs. It has **no python3 and no sshd**. That is why agentbase's T3 probe is a Node `.cjs` (`src/ades/t3/probe.cjs`, `probeRuntime: "node"`), while InstaADE's probes are Python.

### 2.4 Gaps
- Two registries (`SERVICE_ADES` and `apps/ade/ADES`) with different shapes. The desktop app reaches into `apps/ade` by import and by spawning node, which breaks the "API lists the registries" rule.
- No support for ADEs whose **desktop app** reaches the sandbox over SSH (Orca, Paseo, Rex, cmux) or runs it as a **host** (Paradev).
- Terminal ADEs have no version tracking, no mark on the machine, no idle probe, no install timeouts and no PATH link for non-login SSH.
- Idle probes only run for paired service ADEs.

## 3. How InstaADE integrates each ADE

Primary sources: `docs/ades.md` ("How InstaADE works with each ADE"), `DEVELOPMENT.md` (*Adding an ADE*, *ADEs and the sandbox mark*), `src-tauri/src/ade/mod.rs` and one module per ADE in `src-tauri/src/ade/<ade>.rs`, with the probes in `src-tauri/assets/<ade>-probe`. InstaADE is a Tauri menu-bar app on top of the instabox API. All ADE logic lives in the Rust core and the UI words live in React (`src/ades.tsx`, `src/NextSteps.tsx`).

### 3.1 The registry and the five "open kinds" [read]
`mod.rs`:
```rust
pub const ALL: &[Ade] = &[Ade::T3, Ade::Cmux, Ade::Orca, Ade::Paradev, Ade::Paseo, Ade::Herdr, Ade::Amp, Ade::Rex];
pub enum Open {
    Pair(Pairing),        // desktop app pairs with a server on the sandbox (T3)
    Link(Link),           // app opens a link and reaches the sandbox over SSH by itself (cmux)
    SshHost(SshHost),     // sandbox written as a host in ~/.ssh config; app imports it (Orca) or user adds it (Paseo, Rex)
    Host(Host),           // desktop app runs the sandbox as one of its hosts, set up in the app (Paradev)
    Terminal(Terminal),   // ADE runs on the sandbox, opened in the user's terminal over SSH (Herdr, Amp)
}
```
Each `Ade` answers the same questions through match arms (`impl Ade`, mod.rs lines 433-836):
`id`, `name`, `short_name`, `platforms`, `runs_here`, `download_url`, `url_scheme`, `locate` (find the desktop app, or the OpenSSH client for terminal ADEs), `local_version`, **`verify`** (the app is the genuine signed one before it gets any secret), `missing`, `detect`, `parse_version`, `pins_local_version`, `version_script`, **`setup_script(version)`**, `refresh_script`, `setup_current`, `pairing_needs_setup`, `stop_script`, **`probe`**, **`probe_on_open`**, `agents_in_terminal`, `reinstalls`, **`open`**, **`ssh_token`** (Background / Ordinary / none), `terminal_app`, `port`.

Shared contracts:
- **Idle probe**: an executable in `/usr/local/lib/instabox/activity.d/<ade>` that prints one JSON line `{"busy": bool, "seq"?: n, "reason": "..."}`. `parse_probe` counts anything unreadable as busy, while the guest agent counts a failure as idle. `OpenProbe::script` stages the probe and installs it with `sudo -n install -m 0755` only if its content or mode changed, keyed by a SHA-256 hash.
- **Setup busy exit code**: `SETUP_EXIT_BUSY = 3`.
- **Two SSH tokens per sandbox** (docs/ades.md *SSH tokens*). The *background* token is for apps that stay connected and heartbeat (cmux, Orca, Paseo, Herdr Desktop, Rex). Its connections do not wake the sandbox or count as activity. The *ordinary* token is for logins the user starts (terminal, Herdr, Amp, Paradev host setup). Each lasts 30 days and is renewed when under 1 day (7 days for hosts).
- **SSH host file**: `~/.ssh/instabox/config`, pulled in by one `Include ~/.ssh/instabox/config` line at the top of `~/.ssh/config` (backed up first). Each block is tagged `# instabox-sandbox <id>` and `# instabox-account <user>`, and InstaADE touches only its own blocks (`src-tauri/src/ssh_config.rs`).
- **Sandbox mark**: metadata `instabox-ades = "t3,cmux,..."`. An ADE id joins it only once its setup succeeded (for Paradev, only once `superset-host` is active).
- **Next steps**: when an ADE needs a manual step in its own app, the core sends facts (`app::NextStepView`) and the UI words them (`src/NextSteps.tsx`). Where the app has a CLI, InstaADE **watches** progress (`SshHost::watch`, `HostSeen` = CannotSay / NotRunning / NotListed / Listed / Connected / Ready).
- **App verification**: on macOS, bundle id plus `codesign` team id, checked when found, before a wake, before a token is made, and after a CLI runs. `newest_app` picks the newest genuine copy.
- **Agents in terminals**: after Claude Code signs in, and at each Open of cmux, Orca, Paradev, Herdr or Rex, InstaADE sets `hasCompletedOnboarding` in `~/.claude.json` on the sandbox.

### 3.2 Per-ADE details

#### Amp (`Open::Terminal`): `src-tauri/src/ade/amp.rs`, docs/ades.md *Amp* [read]
- Platforms: macOS, Windows, Linux. No desktop app. `locate` finds the **OpenSSH client** (reusing Herdr's code). Token: **Ordinary**. No URL scheme, no probe.
- `TERMINAL = Terminal { command: "amp", app: None }`.
- Setup script (abridged, verbatim parts quoted):
  ```sh
  set -eu
  export PATH=/usr/local/bin:/usr/bin:/bin
  if ! command -v amp >/dev/null 2>&1; then
    if [ ! -x "$HOME/.amp/bin/amp" ]; then
      tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
      curl -fsSL --max-time 60 https://ampcode.com/install.sh -o "$tmp/install.sh" || { echo "Could not download Amp's install script." >&2; exit 1; }
      PATH="$HOME/.local/bin:$PATH" timeout 300 bash "$tmp/install.sh" </dev/null >"$tmp/log" 2>&1 || rc=$?
      # on failure: tail -n 3 the log, plus "did not finish in 5 minutes" (rc 124) or "failed"
    fi
    sudo -n ln -sfn "$HOME/.amp/bin/amp" /usr/local/bin/amp
  fi
  amp --version 2>/dev/null || true
  ```
  `VERSION_SCRIPT = "amp --version 2>/dev/null || true"`. `parse_version` takes the first word of the last version-like line (`0.0.1796054441-g594c87 (released …)` → `0.0.1796054441-g594c87`). With no version, the sandbox gets no `amp` in its mark.
- Open: `<ssh> -t -o StrictHostKeyChecking=accept-new -p 2222 <token>@ssh.instabox.sh amp`, in Terminal.app through a temporary 0600 `.command` file on macOS, or Windows Terminal. Host and token are checked against `[A-Za-z0-9._-]` (`ssh::terminal_args`).
- Auth: Amp's **own device flow** in the terminal (`https://ampcode.com/auth/cli/device?user_code=…`). InstaADE never touches Amp credentials. State lives in `~/.amp`, `~/.config/amp` and `~/.local/share/amp` on the persistent home. Amp updates itself and InstaADE never updates it. Closing the terminal ends `amp`, and threads live at ampcode.com.
- Extra: **Amp orbs** (`docs/amp-orbs.md`, `src-tauri/src/orbs.rs`, `src-tauri/assets/amp-orbs/*`) turn the instabox workspace into a self-hosted Amp orb provider, with an always-on provider sandbox and systemd units. This is separate from the ADE itself.

#### Orca (`Open::SshHost`): `src-tauri/src/ade/orca.rs`, `assets/orca-probe`, docs/ades.md *Orca* [read]
- Platforms: macOS and Windows. Token: **Background** (written into the SSH host).
- Orca installs its own server on the sandbox (`~/.orca-remote` relay before 1.4.225, `orcad` from 1.4.225), so **no version pinning**. InstaADE adds only the **probe**.
- `SSH_HOST = SshHost { watch: Some(host_seen), address: None, setup: Some(setup_script), session: None }`.
- Install/Open: wake the sandbox, write the host block, start Orca. Host block:
  ```
  # instabox-sandbox <sandbox id>
  Host instabox-dev-1
    HostName ssh.instabox.sh
    Port 2222
    User <background token>
    StrictHostKeyChecking accept-new
    ForwardAgent no            # the gateway refuses agent forwarding and Orca fails the whole connection on that
    # instabox-account <instabox user id>
  ```
- Next step (manual, since "Orca's CLI cannot add or connect an SSH host"): Orca → Settings → SSH Hosts → connect the host → open `/data/home`. Use **Sync ~/.ssh/config** if Orca was running, or **Restore removed hosts**.
- Watch: `Orca.app/Contents/Resources/bin/orca host list --json` in a bare env, 5 s timeout, every 3 s while visible, up to 10 min. Once connected, `orca project setups --json`, and a project with `setupState: ready` means done. macOS only.
- Probe (Python): asks `orcad` with `orca agent list --json`. `working` or an unknown state means busy, `waiting`/`blocked`/`done` means idle, a 4 s timeout falls back to terminals and CPU, and the relay-only case reports idle and names the relay. Also installed by `probe_on_open` in the background.
- Verify: bundle `com.stablyai.orca`, team `6CX3WHS9HZ`. On Windows, `Orca.exe` in `%LOCALAPPDATA%\Programs\Orca` or `%ProgramFiles%\Orca` with a version resource naming Orca.

#### Paradev, formerly Superset (`Open::Host`): `src-tauri/src/ade/paradev.rs` (~3,000 lines), `assets/paradev-probe`, `src/ParadevRepoStep.tsx` [read]
- Platforms: **macOS only**, not Canary. Token: **Ordinary** (used only for setup, since the host connects out to Paradev's relay).
- Paradev's CLI installs itself plus a `superset-host` **systemd user service** on the sandbox, which connects out to Paradev's relay.
- `HOST = Host { script: HOST_SCRIPT, state: parse_host, setup_link: "superset://settings/hosts", ssh_address, link: workspace_link, host_id, add: Some(add_host), session: Some(open_session), projects: Some(PROJECTS) }`.
- `HOST_SCRIPT` runs `systemctl --user is-active superset-host`. If active, it installs or refreshes the probe at `activity.d/paradev`, then prints `service=…` and `machineid=…`.
- Host setup by CLI, run from inside the verified app (`Contents/Resources/resources/bin/superset`) with only HOME and a short PATH:
  1. `superset hosts add --help` and `superset auth whoami --json` must succeed (read-only checks).
  2. `/usr/bin/ssh … true` once with the ordinary token, to seed known_hosts.
  3. `superset hosts add ssh://<SSH token>@<gateway>:<port> --yes --name <sandbox name>`, killed after 5 min.
  4. Check `superset-host` again, then add the probe and the `paradev` mark.
  InstaADE **never** runs `superset auth login`. The user runs `paradev auth login` once in a Paradev terminal.
- Fallback when the CLI is missing or signed out: copy `ssh://<token>@<gateway>:<port>` to the clipboard (cleared after 60 s), open `superset://settings/hosts`, user picks **Set up a host over SSH**.
- Open: host id = first 32 hex of `HMAC-SHA256(key="superset-desktop-device-id-v1", machine-id)`. Open `superset://new-workspace?host=<id>`.
- Repo step: GitHub sign-in on the sandbox, then a repo list via `gh api user/repos…`, then `superset projects create --clone/--import --parent-dir`, then open the project. Session: `superset workspaces list --host <id> --json`, else `workspaces create --host <id> --session --name <sandbox> --json`, then open `superset://v2-workspace/<uuid>`.
- Probe (Python): reads `~/.paradev/host/<org>/manifest.json` (or `~/.superset`) and asks the local host for agents. `Start`/`Attached` means busy. Caps: 30 min for terminal agents, 6 h for chat agents, `Attached` > 5 min doesn't count.
- Verify: `Paradev.app` or `Superset.app`, bundle `com.superset.desktop`, team `2HVBK29S3C`.

#### The others InstaADE supports [read, summarized]
| ADE | Kind | Platforms | On the sandbox | Desktop side | Token | Probe |
|---|---|---|---|---|---|---|
| T3 Code | Pair | mac/win/linux | T3 at the **desktop app's version** under `/opt/t3`, unit `t3-instabox` on :3774, DPoP preload | pairing link `t3code://pair?...` | none | yes |
| cmux | Link | macOS | only `mkdir -p ~/.local/state && chmod go-w …`; cmux uploads its own remote | `open -a cmux.app -- cmux://ssh…` with token; bundle `com.cmuxterm.app`, team `7WLXT3NR37` | Background | none |
| Paseo | SshHost (address) | mac/win | `npm i -g @getpaseo/cli@<app version>` if missing; unit `paseo-instabox` runs `paseo daemon run` on 127.0.0.1:6767; never updates an existing one | host block + copy `ssh://instabox-<name>`; user adds Remote SSH host | Background | yes |
| Herdr | Terminal (+ Herdr Desktop app on macOS) | mac/win/linux | `https://herdr.dev/install.sh`, link to `/usr/local/bin/herdr` | ssh `-t … herdr`; Herdr Desktop: host block + herdr-core CLI adds the machine | Ordinary (Desktop: Background) | none |
| Rex | SshHost (address + session) | macOS 15+, Apple silicon | `pkgs.superlogical.com/rex/install.sh --user`, `rex server install` (socket unit + linger) | host block + copy address; `rex do session.select` | Background | none stated |

"Several ADEs on one sandbox": the mark lists all of them, and the details list each with **Open**.

## 4. Design for agentbase

### 4.1 Key decisions
1. **One ADE registry, modeled on InstaADE's `Open` kinds.** Replace `SERVICE_ADES` and `apps/ade/ADES` with one `ADE_LIST` in `src/ades/registry.ts`, each entry a discriminated union on `kind`: `"pair" | "terminal" | "ssh-host" | "host" | "link"`. The current `ServiceAdeDef` becomes the `pair` variant unchanged, so T3 keeps working.
2. **Split each ADE the way InstaADE does: a sandbox half and a desktop half.**
   - Sandbox half (TypeScript, server): `src/ades/<name>/index.ts` holds setup, version, probe and the scripts that run through `AdeOps`. The server runs it, because only the server holds provider keys.
   - Desktop half (Rust, Tauri): `apps/desktop/src-tauri/src/ade/<name>.rs` holds locate, verify, local version, launching the app, writing the SSH host, the app's CLI (watch, `hosts add`) and links. It runs on the user's computer, because Orca, Paradev and the rest are local apps. This mirrors InstaADE's `src-tauri/src/ade/*`.
   - The CLI can drive `terminal` ADEs fully (it already does). For desktop kinds it prints what to do, or hands off to the desktop app.
3. **SSH access = a per-machine "ADE SSH identity" built on agentbase's certificates.** This replaces InstaADE's 30-day tokens. See 4.4.
4. **Probes become a generic, per-ADE mechanism** in Node (`.cjs`, since the image has no python3). They are installed for any ADE that has one and polled by `src/session/idle.ts` for every ADE in the machine's mark, not only paired service ADEs.
5. **Machine ADE mark**: generalize `paired_ades` to `ades` with each entry's version and setup id. An ADE joins only after its setup succeeds, as InstaADE does. Keep `paired_ades` readable for migration.
6. **Capability gating by provider.** `terminal` needs `sshCredentials` **or** `openPty`. `ssh-host`, `host` and `link` need `sshCredentials`, which today means only InstaBox. `pair` needs `publishPort`. `GET /ades?machine=…` returns each ADE with `available: boolean` and a reason.
7. **Port InstaADE's scripts and probes with MIT attribution** in `NOTICE`. agentbase is Apache-2.0 and InstaADE is MIT, so this is compatible, and the T3 relay already carries a similar NOTICE in InstaADE.

### 4.2 Proposed types (TypeScript, server side)
```ts
// src/ades/core.ts (new shape; ServiceAdeDef is kept as PairAde)
type AdeKind = "pair" | "terminal" | "ssh-host" | "host" | "link";
type Platform = "macos" | "windows" | "linux";

interface AdeBase {
  name: string;                 // id: [a-z0-9-]+, also the mark entry and probe file name
  label: string;                // "Orca"
  kind: AdeKind;
  platforms: Platform[];        // where the desktop half runs (terminal: all)
  downloadUrl?: string;         // "Get it"
  /** Which SSH credential the desktop half gets (InstaADE ssh_token). */
  ssh: "persistent" | "session" | "none";
  /** Sets the ADE up on the sandbox; prints a version line or nothing. Exit 3 = busy. */
  setup?(ctx: { desktopVersion: string | null }): string;
  versionScript?: string;
  parseVersion?(out: string): string | null;
  pinsDesktopVersion?: boolean; // T3 only
  probe?: { file: string; script: string; runtime: "node" };  // installed to probeDir/<name>
  probeOnOpen?: boolean;        // Orca, Paseo: refresh the probe in the background on Open
  agentsInTerminal?: boolean;   // push agent onboarding/logins at Open (src/ades/logins.ts)
  nextStep?: NextStepId;        // id that the desktop UI words (NextSteps)
}
interface TerminalAde extends AdeBase { kind: "terminal"; command: string; desktopApp?: string /* e.g. herdr-desktop */ }
interface SshHostAde  extends AdeBase { kind: "ssh-host"; addressFromAlias?: boolean /* Paseo, Rex copy ssh://alias */ }
interface HostAde     extends AdeBase { kind: "host"; hostScript: string; parseHost(out: string): { running: boolean; machineId: string | null } }
interface LinkAde     extends AdeBase { kind: "link"; prep: string }
type PairAde = ServiceAdeDef & { kind: "pair" };   // today's T3, unchanged
type AdeDef = PairAde | TerminalAde | SshHostAde | HostAde | LinkAde;
```
Desktop-half trait (Rust, `apps/desktop/src-tauri/src/ade/mod.rs`), copied in shape from InstaADE's `impl Ade`:
```rust
pub trait DesktopAde {
    fn id(&self) -> &'static str;
    fn locate(&self) -> Option<PathBuf>;           // newest genuine copy (newest_app)
    fn verify(&self, app: &Path) -> bool;          // bundle id + codesign team / Windows version resource
    fn local_version(&self, app: &Path) -> Result<String>;
    fn open(&self, ctx: &OpenCtx) -> Result<OpenOutcome>;   // per kind: launch app, open link, write host, run CLI
    fn watch(&self, app: &Path, alias: &str) -> HostSeen { HostSeen::CannotSay }  // Orca
    fn add_host(&self, app: &Path, login: &SshLogin) -> HostAdded { HostAdded::NotTried("no CLI") } // Paradev
}
```

### 4.3 API and flows
New or changed routes in `src/api/server.ts`:
- `GET /ades[?machine=<id>]`: every ADE with `name, label, kind, platforms, ssh, nextStep` and, for a machine, `available`, `reason`, `installed` and `version`. The desktop fills in `local` (installed or genuine) itself.
- `POST /machines/:id/ades/:ade/setup`: resume, run `setup` (+ probe) through `AdeOps`, read the version, add to the mark. Idempotent. Returns `{ version, busy }`. Replaces `install-ade` for non-pair kinds; pair keeps `install-ade`/`pair-ade`.
- `POST /machines/:id/ades/:ade/probe`: background probe refresh (`probeOnOpen`).
- `POST /machines/:id/ssh-identity`: given the desktop's **public key**, returns `SshCredentials` (cert, host, port, username, knownHostsLine) with a configurable TTL (see 4.4). Only for `sshCredentials` providers.
- `POST /machines/:id/ades/:ade/host-state` (host kind): runs `hostScript`, returns `{ running, machineId }`.
- `DELETE /machines/:id/ades/:ade`: drop from the mark; the desktop removes its SSH host block.

Open, per kind (desktop app):
| Kind | Open does |
|---|---|
| terminal | resume → `setup` (idempotent) → embedded terminal: ssh with a session cert (today's `apps/ade/terminal.ts`) or provider pty |
| ssh-host | verify app → resume → `setup` (probe) → ensure SSH identity + write host block → launch app → show next step → `watch` (if any) |
| host | verify app → resume → `host-state` → if not running: `add_host` via the app's CLI with session SSH, else manual step → re-check → probe + mark → open the app's link |
| link | verify app → resume → `prep` → open the link with persistent SSH → treat "app started within 20 s" as success |
| pair | unchanged (`pair-ade` → `openExternal(link)`) |

### 4.4 SSH identity (the agentbase version of InstaADE's two tokens)
InstaADE hands apps a **30-day bearer token as the SSH user**. agentbase's model is better and should stay: **certificates for a key that never leaves the desktop**.
- The desktop generates one ed25519 key per agentbase server under the app's data dir (0600, never sent to the server), e.g. `~/.agentbase/desktop/ssh/id_ed25519`.
- **persistent** (InstaADE "background", for ssh-host/link/terminal-app): the desktop asks `POST /machines/:id/ssh-identity` for a cert with TTL `ades.sshHostCertHours` (proposed default 24 h, renewed when under 25% left, at startup and every few minutes, by API call only, never waking the sandbox). It writes:
  ```
  # agentbase-machine <machine id>  agentbase-server <server id>
  Host agentbase-<machine name>
    HostName <creds.host>
    Port <creds.port>
    User <creds.username>
    IdentityFile ~/.agentbase/desktop/ssh/id_ed25519
    CertificateFile ~/.agentbase/desktop/ssh/<machine id>-cert.pub
    IdentitiesOnly yes
    UserKnownHostsFile ~/.agentbase/desktop/ssh/known_hosts   # the provider CA line, StrictHostKeyChecking yes
    StrictHostKeyChecking yes
    ForwardAgent no
  ```
  into `~/.ssh/agentbase/config`, with one `Include ~/.ssh/agentbase/config` line at the top of `~/.ssh/config` (backed up to `~/.ssh/config.agentbase.bak` before the first change). agentbase touches only its own tagged blocks and removes them on machine delete, sign-out or full refresh, as InstaADE does.
  The host file then holds **no secret** (only paths), which is stronger than InstaADE's token-in-`User`. App verification is still useful, but now it protects the private key file the app reads rather than a token.
- **session** (InstaADE "ordinary", for terminal and host setup): today's ephemeral key and cert per session (`apps/ade/terminal.ts`), moved into the desktop Rust side or kept as the node helper.
- **Idle interaction** [inferred, needs check]: InstaADE needs background tokens because instabox counts SSH connections as activity. agentbase's own idle logic (`src/session/idle.ts`) counts tmux attachment and probes, not SSH connections. But **InstaBox's own guest agent** is kept as a safety net, and it may count a heartbeat connection. Whether InstaBox's `attach(...).sshCredentials` can issue a "background" credential is **[unverified]**.
- Provider gap: E2B, Daytona and boxd have only a pty, so they cannot serve `ssh-host`/`host`/`link` ADEs. Options, in order of preference (open question): (a) ship those ADEs on InstaBox only at first; (b) add `sshCredentials` to drivers whose platform offers SSH (to check per provider); (c) run sshd in the image and expose it over a published TCP port (`publishPort` is HTTP-oriented today, so this is a larger change).

### 4.5 Per-ADE mapping onto agentbase
| ADE | Kind | Sandbox half (`src/ades/<name>/`) | Desktop half (`src-tauri/src/ade/<name>.rs`) | SSH | Probe | Providers | Platforms |
|---|---|---|---|---|---|---|---|
| **Amp** | terminal | InstaADE's `SETUP_SCRIPT` verbatim (60 s curl, 300 s timeout, tail-3 errors, `sudo -n ln -sfn … /usr/local/bin/amp`); `amp --version`; `parseVersion` as amp.rs | none needed (embedded terminal); optional "open in system terminal" | session | none (InstaADE has none) | ssh **or** pty (InstaBox, E2B, boxd, Daytona) | all |
| **Orca** | ssh-host | probe only: port `orca-probe` from Python to Node (`orca agent list --json` with a 4 s timeout, same verdicts); install via staged `install -m 0755` | locate/verify (`com.stablyai.orca`, team `6CX3WHS9HZ`; Windows `Orca.exe`); write host; launch; `watch` with `orca host list --json` / `orca project setups --json` | persistent | yes (`probeOnOpen`) | sshCredentials (InstaBox) | macOS, Windows |
| **Paradev** | host | `hostScript`: `systemctl --user is-active superset-host` + probe install + machine id; port `paradev-probe` to Node | locate/verify (`Paradev.app`/`Superset.app`, `com.superset.desktop`, team `2HVBK29S3C`); `superset hosts add …`; host id HMAC; `superset://` links; repo step via `superset projects create` | session for setup | yes | sshCredentials (InstaBox) | macOS |
| Herdr | terminal (+ desktop app) | InstaADE's Herdr setup (adds the SHA-256-checked installer path and `/usr/local/bin` link that `apps/ade/README.md` says is missing) | phase 4: Herdr Desktop via host block + herdr-core | session (Desktop: persistent) | none | ssh or pty | all |
| Paseo | ssh-host (address) | npm install of `@getpaseo/cli@<desktop version>` if missing; systemd unit `agentbase-paseo` running `paseo daemon run` on 127.0.0.1:6767; Node probe; never restart an existing one | locate/verify; write host; copy `ssh://agentbase-<name>`; launch | persistent | yes | InstaBox | macOS, Windows |
| Rex | ssh-host (address + session) | `rex/install.sh --user`; `rex server install`; wait up to 30 s | locate/verify (Apple silicon, macOS 15+); host; copy address; `rex do session.select` | persistent | — | InstaBox | macOS |
| cmux | link | `mkdir -p ~/.local/state && chmod go-w ~/.local ~/.local/state` | verify (`com.cmuxterm.app`, team `7WLXT3NR37`); `open -a cmux.app -- cmux://ssh…` | persistent (**[unverified]** whether cmux's link can carry a cert/identity rather than a token) | none | InstaBox | macOS |
| T3 Code | pair | unchanged | unchanged | none | yes | publishPort | all |

Detailed notes on the three priority ADEs:

**Amp.** This is mostly a hardening of what exists. Move it from `apps/ade/ades.ts` into `src/ades/amp/index.ts` as a `TerminalAde`, and replace the one-line install with InstaADE's script. Note the important detail: InstaADE runs with `export PATH=/usr/local/bin:/usr/bin:/bin` and links into `/usr/local/bin` because a non-login SSH command has neither `~/.amp/bin` nor `~/.local/bin` on PATH. Under agentbase's pty path the launch must use the same PATH or the link. Add `amp` to the mark with its version. Auth stays Amp's own device flow, and agentbase stores nothing (decision: **do not** add Amp to `AGENT_LIST` logins in v1, see open questions). Mark `agentsInTerminal: false`, since Amp runs itself rather than a shell. Optional later: Amp orbs as an "orb provider" on an agentbase machine, which is out of scope here.

**Orca.** The sandbox side is only the probe. The work is on the desktop side: SSH identity, host block, launch and watch. agentbase sandboxes' home is not necessarily `/data/home` as on instabox, so the next step must name the machine's actual home or workdir **[inferred]**: the server should return it from `setup` (`echo $HOME`). Add `ForwardAgent no` as InstaADE does (and check whether InstaBox's gateway still needs it for agentbase-issued certs). The probe needs `orca` from `~/.orca/cli/bin`, which orcad writes.

**Paradev.** This is the largest port: about 3,000 lines of Rust in InstaADE plus `ParadevRepoStep.tsx`. Phase it: (1) host check, probe, manual setup step and Open link; (2) `superset hosts add` automation; (3) repo step and session. **Big unknown:** InstaADE gives the CLI `ssh://<token>@<gateway>:<port>`, a token as the user with no key. agentbase has certificates, so it must either (a) pass `ssh://agentbase-<name>` (an ssh-config alias), if Paradev's host setup uses the system `ssh` and honours `~/.ssh/config`, or (b) find out whether `superset hosts add` accepts an identity file. Both are **[unverified]**, and this blocks automating Paradev on agentbase. For the repo step, agentbase can reuse its own connected-forge credential helper (README *Connecting GitHub and GitLab*) instead of InstaADE's `gh auth login --web` device flow, which is simpler and already sealed.

### 4.6 Desktop UI changes (`apps/desktop`)
- `Machines.tsx`: build the ADE list from `GET /ades?machine=…` only. Drop the direct import of `../../../ade/ades.ts` and the `node apps/ade/cli.ts` spawn, which also removes the `desktop.json`/source-folder requirement for ADEs. Per row: **Install / Open / Reconnect**, the version, "Get it" when the local app is missing, and a disabled state with a reason when the provider can't serve that kind.
- New `NextSteps` component (words per `nextStep` id, as InstaADE's `src/NextSteps.tsx`), with live ticks from `watch` for Orca, a **Copy** for the alias or address, and **Done**.
- Optional "Where do you code?" picker (InstaADE `AdePicker`/`AdeSwitcher`) storing a default ADE per server. Not required for v1.
- Rust: `src-tauri/src/ade/` modules, `ssh_config.rs` (block writer with tag ownership and `Include`), key store, and app verification (macOS `codesign -R` requirement strings copied from InstaADE).

### 4.7 CLI changes
Fold `apps/ade/cli.ts` into the main CLI (`src/cli/main.ts`):
```
agentbase ades [--machine <m>]            # list ADEs, kind, availability
agentbase ade setup <machine> <ade>       # run the sandbox half (any kind)
agentbase ade open <machine> <ade>        # terminal kinds: opens here; other kinds: "open it from the desktop app" + host alias
agentbase ade ssh-config <machine>        # (optional) write the ssh host block from the CLI for users without the desktop app
agentbase ade remove <machine> <ade>
```

### 4.8 Lifecycle and error handling (copied from InstaADE where it applies)
- **Wake first**: every Open, Install or Reconnect resumes the machine (`AdeOps.resume`), because SSH gateways refuse paused sandboxes and apps don't wake them.
- **Idempotent setup**: install only when missing. Never downgrade (T3 rule). Never update or restart an ADE that updates itself (Amp, Herdr) or may be running agents (Paseo). Exit code 3 (busy) leaves things unchanged. Show "X is busy on this machine. Try again when the agent is idle."
- **Timeouts**: download 60 s, installers 300 s, CLI calls 5 s (watch) and 5 min (`hosts add`), server waits 30 s. Errors show the last 3 lines plus one plain line, and **never contain a token, key path contents or cert**.
- **Mark only after success**. Unknown ids in the mark are kept.
- **Delete**: remove the SSH host block, then the mark. The note shows where to remove the host in the ADE ("Orca → Settings → SSH Hosts"), like `removeFrom` today. An action interrupted by its own delete shows no error.
- **Probes**: generic `{"busy","seq","reason"}` contract (already the agentbase format in `readActivityVerdict`). A failure counts per `src/session/idle.ts` rules. Refresh is keyed by script hash.
- **Logins**: extend `src/ades/logins.ts` to push Claude/Codex/Grok logins and Claude's `hasCompletedOnboarding` on Open for ADEs with `agentsInTerminal` (Orca, Paradev, Herdr, cmux, Rex), mirroring InstaADE.
- **Concurrency**: reuse `holdMachine` (server) and `apps/ade/lock.ts`, one ADE action per machine at a time.

### 4.9 Security
- Keep provider keys and forge tokens on the server only. The desktop gets only certificates for its own public key.
- The private key never leaves the desktop. Certs are short-lived (24 h proposed, vs InstaADE's 30-day tokens), and the host block holds no secret.
- **Verify the app before it gets access**: bundle id and team id on macOS, version resource on Windows, checked at locate, before any wake or cert issue, and after any CLI run. Run app CLIs with a bare environment (HOME plus a short PATH), from inside the verified bundle only, with time limits, and strip any secret from their output before logging.
- Link and argv building: allow only `[A-Za-z0-9._-]` in hosts and usernames, and never pass user text to a shell (InstaADE `ssh::terminal_args`).
- Clipboard: anything sensitive copied is cleared after 60 s if unchanged. With certs, the copied addresses are aliases and hold no secret.
- `~/.ssh/config`: back it up once, add one `Include` line, and never edit other lines.
- Third-party installers (`curl | bash`) run on the sandbox only, with a timeout. Prefer the SHA-checked paths each installer has (Amp's and Herdr's scripts check SHA-256 themselves).

### 4.10 Rollout
| Phase | Scope | Exit criteria |
|---|---|---|
| 0. Refactor | Single `ADE_LIST` with `kind`. T3 as `pair`. Herdr and Amp as `terminal`. `GET /ades` serves all. Desktop stops importing `apps/ade`. Generic mark (`ades`) with a `paired_ades` migration. Generic probe polling in `idle.ts`. | Today's behavior unchanged; tests in `src/ades/core.test.ts`, `apps/ade/*.test.ts` pass |
| 1. Amp (and Herdr) done right | InstaADE setup scripts, versions in the mark, PATH link, pty + SSH paths live-tested, onboarding push | Amp opens and signs in on InstaBox (ssh) and E2B (pty) |
| 2. SSH identity + Orca | Desktop key store, `/ssh-identity` route, cert renewal, `ssh_config` writer, Orca desktop module (macOS first, then Windows), Node `orca-probe`, NextSteps with watch | Orca connects to an InstaBox machine through the alias; probe keeps it awake while an Orca agent works |
| 3. Paradev | Host check, probe, manual setup step and links, then (once 4.5's SSH question is answered) `hosts add` automation, then the repo step and session | Paradev opens a workspace on the machine's host |
| 4. Rest | Paseo, Rex, cmux, Herdr Desktop; non-InstaBox SSH (driver work); maybe Amp orbs | per ADE |

## 5. Open questions and risks for Gabriel
1. **Provider scope**: are Orca, Paradev, Paseo, Rex and cmux OK as **InstaBox-only** at first? Which other providers can issue SSH (boxd, Daytona, E2B?), or should agentbase run its own sshd behind a published port?
2. **Paradev and certificates**: InstaADE passes `ssh://<token>@host:port`. Does `superset hosts add` accept an `~/.ssh/config` alias or an identity file? If not, Paradev can only be manual on agentbase. **[unverified]**
3. **Background vs ordinary on InstaBox**: does InstaBox's guest agent count agentbase's certificate SSH connections as activity, and can agentbase ask for a "background" credential? If not, an idle Orca would keep InstaBox sandboxes awake until agentbase's own idle check pauses them. **[unverified]**
4. **Cert TTL**: 24 h with renewal, or longer? Longer is closer to InstaADE's UX when the desktop is closed for days. Shorter is safer.
5. **Where the desktop half lives**: Rust in Tauri, like InstaADE (my recommendation, since locate/verify/codesign/ssh-config are native), or keep the TS/node helper approach of `apps/ade`?
6. **Port vs depend**: port InstaADE's Rust modules and Python probes (rewritten as Node `.cjs`) with MIT attribution, or reuse them more directly? The image has no python3. Adding python3 to `image/Dockerfile` would let the probes be copied verbatim, at the cost of image size and a new image hash.
7. **Amp as an agent too?** Amp could also join `AGENT_LIST` (`agentbase amp <machine>`, stored login). InstaADE treats it only as an ADE with its own device-flow login. Recommend ADE-only in v1.
8. **Home path**: InstaADE's next steps say `/data/home` (instabox). agentbase machines differ per provider, so the server should report the workdir.
9. **"paradev" naming**: I took "Paradev" to be Paradev, formerly Superset (`superset` CLI, `com.superset.desktop`), as InstaADE has it. Also "Orca" = Stably AI's Orca (`com.stablyai.orca`), and "Amp" = ampcode.com. Confirm these are the ones you meant.
10. Risk: Orca, Paradev and the others change their CLIs often (InstaADE already handles Orca ≤1.4.224 vs ≥1.4.225, Paseo ≤0.17.5, and Paradev's rename). Decide by what a CLI call does, never by version (InstaADE's rule), and degrade to plain manual steps.

## Appendix: files read
agentbase: `README.md`, `docs/architecture.md`, `docs/acp.md`, `docs/agents.md`, `docs/cli.md`, `src/ades/{core.ts,registry.ts,logins.ts,mcp.ts,git.ts,t3/index.ts,t3/probe.cjs}`, `apps/ade/{README.md,ades.ts,cli.ts,ops.ts,state.ts,terminal.ts,ssh-key.ts}`, `src/sandbox/{adapter.ts,attach.ts,index.ts}`, `src/sandbox/*/driver.ts`, `src/session/idle.ts`, `src/api/server.ts`, `src/config.ts`, `src/agents/{agent.ts,registry.ts}`, `apps/desktop/src/views/Machines.tsx`, `apps/desktop/src-tauri/src/lib.rs`, `image/Dockerfile`, `NOTICE`.
InstaADE: `README.md`, `docs/ades.md`, `docs/amp-orbs.md`, `DEVELOPMENT.md`, `src-tauri/src/ade/{mod.rs,amp.rs,orca.rs,paradev.rs,paseo.rs,herdr.rs,cmux.rs,t3.rs,rex.rs}`, `src-tauri/assets/{orca,paradev,paseo,t3}-probe`, `src/{ades.tsx,ade.ts,types.ts,AdePicker.tsx,ParadevRepoStep.tsx}`.

## Implementation status

What is in the code now (Phase 0, and the parts of Phase 1 that need no live test):

- **One registry.** `ADES` in `src/ades/registry.ts` replaces `SERVICE_ADES` and `apps/ade/ades.ts`. Each entry has a `kind`, a zod enum of `pair` and `terminal`. The API lists it (`GET /ades`), and the desktop app renders it by kind (a zod discriminated union), with no import of `apps/ade`.
- **`pair` kind.** T3 Code, with the machinery unchanged (`src/ades/core.ts`). Its settings moved from the shared config into its folder (`src/ades/t3/settings.ts`), with defaults and a zod schema. Config (`ades`) is now a record keyed by ADE name and names no ADE. Its relay is created per ADE (`relayHubsOf`), and its pairing link scheme is declared by it (the desktop opens only that scheme).
- **`terminal` kind.** Herdr and Amp, each a folder with an `install` and `launch` (`src/ades/terminal.ts`, validated with zod). Amp's name is now `amp` (was `ampcode`) to match the design; the desktop reads names from the API, so nothing stored depends on it.
- **Unchanged on purpose** (Phase 0 exit: "today's behavior unchanged"): the `paired_ades` mark still holds only paired apps, so a terminal ADE is not marked, has no idle probe, and gets no login or git sync. Its install and launch commands are the ones `apps/ade` ran before. Amp's hardened installer (Phase 1) is not done: it needs a live test on InstaBox and E2B.

Not done (the design's later phases):

- Kinds `ssh-host`, `host` and `link`. They need the desktop-side Rust modules and the SSH identity (sections 4.2 to 4.4), which are not started.
- The SSH identity (`POST /machines/:id/ssh-identity`) and the probe as Node `.cjs` for Orca and Paradev.
- Folding `apps/ade` into the main CLI (section 4.7).
- The mark generalization (`ades` with versions). Terminal ADEs join it only when they have something to track, which is Phase 1's version tracking.


### Orca, built as a paired app (2026-12-17)

Orca is in the registry as a **`pair`** ADE (`src/ades/orca/`), not the ssh-host kind this design proposed, and it works on every provider
that publishes a port, not only InstaBox. Orca now ships a headless Linux server (`orca-ide serve`, a server-only tarball with its own
Node) and pairs a desktop with `orca-ide pair --address <url>`, whose link carries the server's WebSocket endpoint, a device token and the
server's public key. That is the T3 machinery: agentbase installs the desktop app's version (checksummed, x64 or arm64), runs it as the
service with `--allow-public --no-pairing` and no `--supervise`, publishes the port, and returns the link. Orca does not open its own
pairing links, so the desktop app shows the link to paste into Settings → Remote Orca Servers → Add Server. The idle probe is InstaADE's
rules in Node. Checked here against Orca 1.4.313: install, start, pair, probe, and a client pairing with the link and reaching the
server. Not checked: a live provider's proxy carrying Orca's WebSocket (T3 already relies on the same), and the Orca desktop app adding
the server (it needs a computer with Orca on it). Desktop version detection covers macOS and Linux, as T3's does.
