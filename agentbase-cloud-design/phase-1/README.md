# Phase 1 — Cloud tier control plane

Specs and tickets sit here. `prompts/` holds design and implementation session prompts, `history/` holds retired or absorbed docs, and `indexing/` holds the research notes for this phase.

Research index: [`indexing/README.md`](indexing/README.md).

**Objective:** a person who upgrades in the desktop app signs in with GitHub or Google and has machines managed for them, with git through our own apps and tools through Composio, while self-hosted mode keeps working without sign-in.

**Status:** designing (2026-12-15). Next:
1. An independent spec-reviewer round on each architecture spec (up to three rounds).
2. Gabriel's answers to Q1–Q18.
3. BINDING approval.
4. Then the program pass.

## Boundaries

- The provisioner, its job loop, and the choice and integration of machine providers are deferred by Gabriel (2026-12-15). Only the job-row contract they will consume is here (P1.2 D5).
- Agent sessions, turns and terminals on cloud machines belong to a later phase (Q11).

| File | Role |
|------|------|
| `PHASE1_P1.1_CLOUD_TIER_AND_DESKTOP_UPGRADE.md` | **draft** (2026-12-15) P1.1 Two modes and the desktop upgrade — D1–D4, L1–L3. Local mode by default; the upgrade signs in in the browser; the shell keeps tokens and the model credential in the OS keychain and sends the credential only on create and resume |
| `PHASE1_P1.2_MACHINE_LIFECYCLE.md` | **draft** (2026-12-15) P1.2 Machine lifecycle — D1–D6, L1–L4. Ten states with a crash rule each; a sealed bootstrap; the job-row contract; eight reconcile cron jobs |
| `PHASE1_P1.3_DATA_MODEL_AND_WORKER_API.md` | **draft** (2026-12-15) P1.3 Data model and edge API — D1–D2, L1–L3. Six tables with no token column; writes only through the edge; the route list |
| `appendix/SCHEMA_DDL.md` | Exact DDL, indexes and one RLS policy per table for P1.3; Part B holds additions pending Q1–Q3 and Q7. The only code in the design, at the brief's request |
| `PHASE1_P1.4_GIT_CREDENTIALS.md` | **draft** (2026-12-15) P1.4 Git credentials — D1–D6, L1–L3. One mint function; verified TTLs; a helper reading env, refreshing through the edge with a machine token; an advisory branch-prefix rule |
| `PHASE1_P1.5_COMPOSIO_TOOLS.md` | **draft** (2026-12-15) P1.5 Composio tools — D1–D5. The brief's five rules, our own rotation horizon, an identity mapping; blocker B-1: the MCP headers carry a project-scoped credential |
| `FAILURE_MODES.md` | Phase-wide note: provider down, Composio down, paused a week, a token expiring mid-run |
| `reviews/` | Not created: no independent review has run yet |

Program (`*_PROGRAM.md`) and tickets (`*_TICKETS.md`) files are not written. The kit requires a BINDING architecture before program design, and a BINDING program before tickets.
