# agentbase cloud tier

The cloud tier is **the agentbase server we already have, run for many people, on Postgres.** Nothing else.

| File | What it is |
|------|------------|
| [DESIGN.md](DESIGN.md) | The design: parts, sign-in, data, machines, git, tools, model login, failures, build order |
| [DECISIONS.md](DECISIONS.md) | What the first draft got wrong and what was cut; answers to all 18 open questions; the three calls made on 2026-12-16 |

The first draft (five specs, an ADR file, a conflicts file, 18 open questions, ~90 KB) is in git history at `6f8b73e`. It designed a new distributed system (Cloudflare Worker, jobs, a provisioner, leases, a sealed-bootstrap table, eight crons) that re-did what `src/` already does. This replaces it.

Design only: no product code here. Verified against `main@6f8b73e`.
