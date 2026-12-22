# agentbase cloud: phases

Status: draft (2026-12-19). Simplified from 8 phases and 38 subphases. The cuts are listed at the end.
Depends on: [PLAN.md](../PLAN.md) (what ships first), [SPEC.md](../SPEC.md) (what the system is), code at `t3/cloudflare-workers-cloud-version` `4cf110c`.

Each phase is a folder. Each subphase is one file, built and merged in order. A subphase is done when its **Done when**
list passes. A phase is done when its last subphase is and its acceptance line passes.

| Phase | Subphases | Accepted when |
|---|---|---|
| [1. Accounts](phase-1/) (done) | [1.1 Worker and sign-in](phase-1/PHASE1_P1.1_WORKER_AND_SIGN_IN.md), [1.2 Tokens and scopes](phase-1/PHASE1_P1.2_TOKENS_AND_SCOPES.md), [1.3 Sign-out and deletion](phase-1/PHASE1_P1.3_SIGN_OUT_AND_DELETION.md) | A new user signs in on the web and the CLI, and a `machines:read` token cannot create a machine. |
| [2. Core API](phase-2/) (done) | [2.1 Route table and host adapters](phase-2/PHASE2_P2.1_ROUTES_AND_ADAPTERS.md), [2.2 Vault](phase-2/PHASE2_P2.2_VAULT.md), [2.3 Provider keys and agent logins](phase-2/PHASE2_P2.3_PROVIDER_KEYS_AND_LOGINS.md), [2.4 Machines on E2B](phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md), [2.5 Git connections](phase-2/PHASE2_P2.5_GIT_CONNECTIONS.md) | The CLI's machine and provider tests pass against staging. |
| [3. Clients](phase-3/) (done) | [3.1 CLI servers and login](phase-3/PHASE3_P3.1_CLI_SERVERS_AND_LOGIN.md), [3.2 Desktop server setting](phase-3/PHASE3_P3.2_DESKTOP_SERVER_SETTING.md), [3.3 Cloud import](phase-3/PHASE3_P3.3_CLOUD_IMPORT.md) | The desktop lists machines from the cloud and from the local server, and a local account imports cleanly. |
| [4. Sessions and agents](phase-4/) | [4.1 Turns, events and git](phase-4/PHASE4_P4.1_TURNS_EVENTS_AND_GIT.md), [4.2 Idle pause](phase-4/PHASE4_P4.2_IDLE_PAUSE.md), [4.3 `agentbase run`](phase-4/PHASE4_P4.3_AGENTBASE_RUN.md) | An agent in a shell runs one prompt on E2B and gets the result, and the sandbox pauses afterwards. |
| [5. Terminals and approvals](phase-5/) (implemented) | [5.1 Pty relay and reattach](phase-5/PHASE5_P5.1_PTY_RELAY_AND_REATTACH.md), [5.2 Approvals](phase-5/PHASE5_P5.2_APPROVALS.md) | An interactive session survives a dropped connection. |
| [6. Launch](phase-6/) | [6.1 Environments and keys](phase-6/PHASE6_P6.1_ENVIRONMENTS_AND_KEYS.md), [6.2 Quotas, rate limits and logs](phase-6/PHASE6_P6.2_QUOTAS_RATE_LIMITS_LOGS.md), [6.3 Backups and restore](phase-6/PHASE6_P6.3_BACKUPS_AND_RESTORE.md), [6.4 Load check](phase-6/PHASE6_P6.4_LOAD_CHECK.md) | Restore runs on staging, staging and production share nothing, and the load check passes at the launch numbers. |
| [7. More providers](phase-7/) | [7.1 Other sandbox providers](phase-7/PHASE7_P7.1_OTHER_PROVIDERS.md) | Each provider's live test passes on the deployed Worker. |

**Not scheduled.** PLAN.md defers these. They have no phase until someone picks them up: Composio tools, T3 and Orca
pairing, the device daemon, and a privacy notice. The old drafts are in the cut list below.

## Decisions these phases make

SPEC.md leaves these open or says something else. Each is a proposal until the spec is reviewed.

1. **Tokens name their user.** Form: `ab<kind>_<user_id>.<secret>`. The `.` separates them because base64url secrets
   contain `_`. `user_id` is the WorkOS user id, and it is also the name of the user's Durable Object. There is no directory object.
2. **The user's Durable Object runs the routes.** The Worker authenticates, checks scopes and forwards.
3. **One vault keyring.** `VAULT_KEYS` plus `VAULT_KEY_ID`, as in P1.1 and P2.2. SPEC §5 names a single `VAULT_KEY`; this replaces it.
4. **Sign-in is WorkOS, not a GitHub OAuth app.** PLAN.md milestone 1 says GitHub OAuth. SPEC §2 and §4 say WorkOS with GitHub
   enabled inside it. These phases follow SPEC. The owner must confirm.
5. **Workers Paid plan from phase 4.** Turns and the pump do not fit the free plan's 10 ms CPU. Switch before phase 4 starts.
6. **`agentbase login` with no argument signs in to the server.** `agentbase login claude|codex|grok` is unchanged.
7. **Import sends plaintext once, over HTTPS.** The server sees each imported secret for one request, and never the `sealKey`.
   `SPEC.md` §12 needs the same wording.

## What was cut, and why

- **Directory object** (old P1.2): it only mapped WorkOS ids to our ids. The WorkOS id can name the object directly.
- **Blobs and Sockets adapters** (old P2.1): built in the phases that first need them (6.3 and 5.1).
- **Key ids for imports, and a rotation job before there is a key to rotate to** (old P2.2, P3.4): key ids stay in the schema
  so rotation is a later job. Rotation is tested at launch (6.1).
- **`agentbase cloud import`** (old P3.4): restored as 3.3, with a different design. The CLI opens each secret with the local
  `sealKey` and sends the plaintext once. The server seals it under the current key. The `sealKey` never leaves the
  machine, so no import key id or cleanup job is needed.
- **Eight provider files** (old P6.1 to P6.8): each said "the SDK bundles and works through fetch". One file now holds the
  per-provider checks. The live-test harness is in 7.1.
- **Nightly failure policy** (old P6.1): a dashboard decision, not a build requirement.
- **Separation script and privacy notice** (old P8.5): the script compared env values to each other. The notice is a legal
  document. Environments are checked by a 401 test (6.1). The notice is not an engineering phase.
- **Invented numbers**: 100 and 20 simulated users, 10 machines, 3 live sandboxes, 4 terminals (listed twice), 256 KiB per tick,
  10 provider calls per tick, 1 s and 3 s alarm intervals, 15 s keepalives, 5 failed ticks. Limits are now settings with defaults. Load
  numbers come from the launch plan (6.4).
- **Load test sign-in case** (old P8.4): rate limits in 6.2 cover sign-in.
- **Small rules that added nothing**: `last_used_at` written at most once a minute; "no header but user-agent"; refresh
  also refreshing the WorkOS session; the 30-second wait cap on provider polls (replaced by "waits go through alarms").
- **A "new user_id after deletion" rule** (old P1.5): with the WorkOS id as the name, sign-in after deletion gets the same id
  and empty storage.
- **MCP server** (PLAN milestone 6): removed on the owner's request. It had a draft phase (4.4), now deleted. PLAN.md still lists it as milestone 6, so PLAN needs the same change.
