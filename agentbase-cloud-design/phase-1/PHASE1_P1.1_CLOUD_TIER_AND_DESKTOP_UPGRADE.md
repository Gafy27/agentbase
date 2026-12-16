# P1.1 Cloud tier: two modes and the desktop upgrade

Status: draft
Depends on: [ADR_FIXED_DECISIONS.md](../ADR_FIXED_DECISIONS.md) (fixed decisions F1–F8), [CODE_SURVEY.md](indexing/CODE_SURVEY.md), [DESKTOP_AUTH.md](indexing/DESKTOP_AUTH.md)

## Design explained

agentbase keeps its open-source, self-hosted mode exactly as it is: a local server, a local token, no account. The cloud tier is an upgrade the person chooses inside the desktop app. Only then do they sign in, and from then on machines are created, paused, resumed and deleted for them, so they no longer bring provider keys.

Example: Ana runs the desktop app locally and clicks **Upgrade to cloud**.
1. Her browser opens the Supabase sign-in page, where she picks GitHub or Google.
2. Supabase sends her back to the app through the app's own link scheme with a one-time code.
3. The app's native shell (not the web view) exchanges the code and keeps the session's refresh token in the operating system keychain.
4. The app switches its API base from her local server to the cloud edge (a Cloudflare Worker). The Providers tab disappears, Repos offers "connect GitHub, GitLab, Bitbucket" through our own apps, and a Tools tab lists Composio toolkits.
5. When she creates a machine, the shell reads her model credential (for example her Claude Code login) from the keychain and sends it once, inside that create request. The edge seals it for the machine's bootstrap and never keeps it in clear text (P1.2).

Why: the person who never upgrades never meets an account, so the OSS promise holds. The person who upgrades gets managed machines without the cloud ever holding their model credential at rest in clear text. The cost is two code paths in the desktop shell (local token or cloud session) and one more trust step (the sealed bootstrap) that the self-hosted mode does not need. [pass 1]

## Context and scope

The OSS server stores the model login sealed on the server (`src/agents/login.ts`, the `subscriptions` table). Fixed decision F7 forbids that in the cloud tier, so the cloud tier needs its own credential path. Today the desktop has no sign-in and no keychain use (`apps/desktop/src-tauri/src/config.rs`). This unit covers the modes, the upgrade flow and the credential path. Machine states are in P1.2, tables and routes in P1.3, git in P1.4 and tools in P1.5. Provisioning is deferred (Gabriel, 2026-12-15).

## Goals and non-goals

Goals:
- Self-hosted mode works with no sign-in and no network call to any cloud service. [pass 1]
- A visible upgrade, GitHub or Google sign-in, and a managed machine list in the same app. [pass 1]
- The model credential lives in the OS keychain and travels only inside create and resume requests. [pass 1]

Non-goals:
- billing and plans;
- teams;
- moving existing self-hosted machines into the cloud;
- a web dashboard;
- an interactive terminal in cloud mode (F8: no PTY infrastructure; see Q11).

## Responsibilities and dependencies

| Part | Owns and hides | Caller-visible behavior | Depends on, and why |
|------|----------------|-------------------------|---------------------|
| Desktop shell (Rust) | The mode, the cloud session, keychain items, and the API transport | The web view asks for a method and a path; the shell picks the base URL and the bearer token | OS keychain (secrets at rest), deep-link plugin (sign-in return) |
| Desktop web view | The screens of each mode | Shows local tabs or cloud tabs from the mode the shell reports; never holds a token | The shell only |
| Supabase Auth | Identity (GitHub, Google), JWT issuing | Access JWT plus refresh token | F1 |
| Cloud edge (Worker) | Validation and job rows | P1.3 routes | F2 |
| Self-hosted server | Everything it does today | Unchanged | None new |

## Decisions and rationale

### D1 — Two modes, chosen in the app, local by default

The app starts in **local** mode, which is today's behavior: the shell reads `config.json` and talks to the local server. **Cloud** mode starts only after a successful upgrade sign-in and persists until sign-out.

Each mode has its own machine list. Cloud mode never shows local machines, and local mode never calls the cloud. Signing out returns to local mode and deletes the keychain items cloud mode created; local data is untouched. This keeps the OSS path free of any account dependency. [pass 1]

### D2 — Sign-in in the system browser, code exchange in the shell

The upgrade opens the system browser on Supabase's OAuth page (GitHub or Google, F1) with PKCE. Supabase returns to the app's registered link scheme with a code that is valid for 5 minutes and usable once.

The Rust shell exchanges it. It keeps the refresh token in the keychain and the access JWT in memory only, and refreshes the JWT before it expires. The web view never sees either token, which is the rule the shell already follows for the local token (`apps/desktop/src-tauri/src/api.rs`).

The scheme name, the Supabase URL and its publishable key, and the edge base URL are app configuration, not constants. [pass 1]

### D3 — Model credential: keychain on the computer, per request to the cloud

In cloud mode, "Sign in" on the Agents tab no longer sends the login to a server. The shell reads the agent's login the same way `agentbase login` does today (the agent's own credential file, or an API key the person types) and stores it as one keychain item per agent.

On **create machine** and on **resume machine** (resume: Q4), the shell attaches the credential for the chosen agent to that one request body over TLS. The edge validates its shape, seals it at once for the machine's bootstrap (P1.2 D3), and drops the clear text. It never writes the clear text to a log, an error or a table.

The credential is not sent on any other request. Deleting the keychain item and re-signing replaces it. [pass 1]

### D4 — What changes in the app in cloud mode

| Area | Local mode (today) | Cloud mode |
|------|--------------------|------------|
| Machines | From the local server; create picks a provider and a key | From the edge; create picks an agent and a size from the edge's size list; status follows P1.2 |
| Providers tab | Provider keys | Hidden: machines are managed |
| Repos tab | Pasted personal tokens | Connect the GitHub App, GitLab OAuth app or Bitbucket OAuth consumer (P1.4); revoke |
| Agents tab | `agentbase login` sends the login to the local server | Login read into the keychain (D3); a status dot shows "in keychain" |
| Tools tab | Composio tools on the local server, if configured | Toolkit grants (P1.5), connect links open in the browser |
| Header | API connected or unreachable | Signed-in email, mode switch, sign out |
| Terminal | Local PTY and server relay | Not offered (F8; Q11) |

[pass 1]

## Invariants

- **L1** A token for the cloud (access JWT, refresh token) or a model credential never crosses into the web view. [pass 1]
- **L2** Local mode makes no request to the cloud edge or to Supabase. [pass 1]
- **L3** The model credential is in a request body only for create and resume. It is never in a URL, a header the edge logs, or a stored row in clear text. [pass 1]

## Unresolved questions and blockers

| Id | Assumption or unknown | Source or evidence gap | Affected decision / blocked work | Resolution needed |
|----|-----------------------|------------------------|----------------------------------|-------------------|
| B-2 | The sealed bootstrap is "stored server-side" in ciphertext form until the provisioner opens it | F7 says never stored server-side; a job row the worker writes must carry it to a provisioner that does not exist yet | D3, P1.2 D3 | Q2 |
| B-6 | The asymmetric JWT signing keys on the Supabase project | JWKS is empty without them (DESKTOP_AUTH.md) | D2 and edge auth | Turn them on when the project is created (build plan step 1) |
| — | Resending the credential on resume | Unknown provider disk behavior on pause | D3 | Q4 |
| — | No terminal in cloud mode | F8 | D4 | Q11 |

## Relevant cross-cutting concerns

- **Trust boundary.** The edge sees the model credential for the duration of one request. The cloud otherwise holds only ciphertext that the provisioner's private key opens (P1.2 D3). The machine holds the credential for its lifetime, as it does in self-hosted mode.
- **Compatibility.** The OSS server, CLI and local desktop mode change in no way required by this unit.

## Changelog
| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-12-15 | draft | D1–D4, L1–L3, B-2, B-6 | First architecture pass | D1: one mode with the cloud always on (breaks no-login OSS). D2: sign-in inside the web view (the web view would hold tokens). D3: keep sealing the login server-side as OSS does (F7 forbids it) | F1–F8 fixed by owner brief; open picks in [OPEN_QUESTIONS.md](../OPEN_QUESTIONS.md) |
