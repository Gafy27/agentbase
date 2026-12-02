# agentbase — phase plan

This is the plan (`paths.plan`) for the agentbase design. It holds one row per phase and the scope every phase shares. Every spec here is a **draft** architecture document. Nothing is BINDING, no spec has been reviewed, and there are no program specs or ticket anexos yet.

**Method:** the factory kit design method. Specs follow `factory/policy/design.md` and `factory/templates/DESIGN_DOC.md`. Phase folders and READMEs follow `factory/policy/phases.md` and `factory/templates/PHASE_README.md`. Research notes follow `factory/policy/indexing.md` and `factory/templates/INDEX_NOTE.md`. The kit itself is not installed in this repository.

**Objective:** a developer signs up, logs in, applies an agent spec from a YAML file and chats with that agent from a terminal, while the agent runs Claude Code or Codex inside an E2B, Daytona or InstaBox sandbox that the service starts, pauses, resumes and destroys.

**Status:** designing (2026-12-02). Architecture pass 1 is written for every unit; later passes amend credentials (OpenComputer), add built-in user login (P1.4), and add shared sandboxes. Next: owner answers the open questions listed in each spec (Q14 is a legal gate on subscription login; Q19–Q21 are login questions; Q22–Q23 are sandbox questions), then an independent architecture review per spec.

## Shared scope

- Built from scratch. No navier, and no durable workflow runtime in v1 (owner, t470u, t473u).
- The control plane runs outside the sandbox. The harness runs inside a provider sandbox. No self-managed VMs (owner, t469u, t474u).
- Agents are written as YAML, stored in Postgres with a content-hash id, versioned per org. Running sessions keep the version they started with. Secret values never touch Postgres (owner, t471u, t472u).
- The API comes first. The CLI is the only v1 product client (owner, t475u, t476u). A small login page exists solely for signup and the CLI's browser handoff (P1.4).
- v1 is the minimum: signup and login, agent apply and list, named sandbox apply, list and delete, a chat session with one agent, streamed events, and stop (owner, t477u, t496u, t497u–t499u). Everything cut is in the [top README's "Not in v1" list](../README.md#not-in-v1).
- People sign up and log in with a built-in email and password; there is no external identity provider. Organization API keys remain for machines. No logins inside the sandbox: an organization model key or a one-time subscription login is bound per run through a model proxy, so the sandbox does not hold the real secret (owner, t480u, t482u, t483u, t485u, t496u; t492u OpenComputer source study).
- Idle sandboxes pause or stop after a grace period and resume on the next message; session states are running, idle, stopped and failed (owner, t484u).

## Phases

| Phase | Objective | Status | Units |
|-------|-----------|--------|-------|
| [Phase 1 — Agents and sessions API](phase-1/README.md) | A person signs up and logs in; an org applies and lists versioned agents and named sandboxes and drives a chat session over REST with a resumable event stream | **draft** (2026-12-02) | P1.1–P1.4 |
| [Phase 2 — Worker and crash recovery](phase-2/README.md) | Each message runs as one turn on a stateless worker, and a worker crash loses no event and leaves no sandbox behind | **draft** (2026-12-01) | P2.1 |
| [Phase 3 — Sandbox, harness and credentials](phase-3/README.md) | A turn runs Claude Code or Codex in an E2B, Daytona or InstaBox sandbox started from the base image, with an API key or the user's subscription login bound per run through a model proxy | **draft** (2026-12-02) | P3.1–P3.3 |
| [Phase 4 — CLI](phase-4/README.md) | A developer logs in, optionally connects a subscription, applies and lists agents, chats with one, and stops the chat from a terminal | **draft** (2026-12-02) | P4.1 |

## Order

Phase 1 comes first because every later unit uses its data model and session states. Phase 2 and Phase 3 can be designed side by side once P1.2 and P1.3 settle: P2.1 calls the seams P3.1 and P3.2 define. Phase 4 needs the P1.3 API and P1.4 login.

## Changelog

| Pass | Date | Status | Change | Picked by |
|------|------|--------|--------|-----------|
| 1 | 2026-12-01 | draft | First plan. Six suggested phases collapsed to four after the v1 scope cut; files, shell and egress moved to "Not in v1". Codex, Daytona, InstaBox, subscription login and idle pause added by later owner messages. Designs hold no code. | owner, t467u–t485u |
| 2 | 2026-12-02 | draft | OpenComputer source study: research note in phase 3, P3.3 D3 becomes a model proxy, P3.2 Q12 and P4.1 D4 updated. No blocker fully closed. | designer, t492u |
| 3 | 2026-12-02 | draft | Built-in user login (P1.4): no external IdP, Argon2id, hashed sessions, localhost CLI handoff, org API keys for machines. Email verification, reset, Google, SSO and MFA not in v1. | owner, t496u |
| 4 | 2026-12-02 | draft | Shared sandboxes: first-class org-scoped records, optional id on the agent, per-session folders, idle per sandbox, stop ends the process. Q22–Q23 and B-28 open. | owner, t497u–t499u |
