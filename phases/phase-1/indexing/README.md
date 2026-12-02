# Phase 1 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know what Brainbase's managed-agents product and its open-source peers do, so the agent spec, storage and session API rest on observed designs; and know what OWASP requires of built-in login.

**Exit criteria:** an agent can explain Brainbase's architecture, UAP's portable fields and how the open-source peers differ, with a source for each claim.

**Locked defaults** (2026-12-01–2026-12-02, owner, t467u–t484u, t496u): built from scratch, not on navier; YAML spec stored in Postgres with a content-hash id and versions; API first; session states running, idle, stopped, failed; built-in email and password login, no external identity provider.

**Open research:** UAP canonical form (P1.1 B-1); Brainbase id scheme and API docs (P1.1 B-2, P1.3 B-3); host TLS for Secure cookies (P1.4 B-27, depends on Q8).

**Entrypoints and reading order:** Brainbase and UAP first, then the alternatives.

**Research order:** official docs and READMEs on the live web; no local checkouts. Source wins over blog posts.

| Note | Question | Status |
|------|----------|--------|
| [`BRAINBASE_AND_UAP.md`](BRAINBASE_AND_UAP.md) | What does Brainbase do, and which parts should agentbase copy? | **draft** (2026-12-01) |
| [`OPEN_SOURCE_ALTERNATIVES.md`](OPEN_SOURCE_ALTERNATIVES.md) | Which open-source projects do what Brainbase does, and how do they differ? | **draft** (2026-12-01, source qualification 2026-12-02) |
| [OpenComputer source notes (phase 3)](../../phase-3/indexing/OPENCOMPUTER_SOURCE_NOTES.md) | What does OpenComputer's source actually do? (full source study lives in phase 3) | **draft** (2026-12-02) |
| [`AUTH_AND_OWASP.md`](AUTH_AND_OWASP.md) | What do the OWASP authentication, password storage and session cheat sheets require of built-in login? | **draft** (2026-12-02) |
