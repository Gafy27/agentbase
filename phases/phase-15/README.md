# Phase 15 — MCP connector and SSRF guard

Specs and tickets sit here.

**Objective:** A person or org adds a token-based MCP server (an upstream URL and one sealed header) as a connection. Every session of that person or org gets it automatically, through the existing tool gateway: the sandbox holds a placeholder and a gateway address that names the connection, never the URL or the header. A guard blocks private, loopback, link-local and cloud-metadata addresses for user-supplied URLs, at add time and on every request, including after DNS resolution.

**Status:** P15.2 and P15.1 implemented (2026-12-03). P15.1 is architecture pass 3, not reviewed. Depends on Phase 14. No open questions or blockers for v1. Next: an independent architecture review.

## Subphases

- **P15.2 — Generic connector gateway** (implemented, slices 1–6, 2026-12-03). The gateway core names no service. GitHub, Firecrawl and the model provider are connector definitions (zod data plus hooks) in `src/connectors/`, served by `src/gateway/`; P15.1 and later connectors plug into the same core. Slice 7 (drop the old columns, remove the `/github-connects` aliases) is Later.

## Boundaries

- Reverses P12.1 D2 / Q85 ("no user or org may add a host") for this connector only. Edits none of P12.1.
- OAuth MCPs, the legacy HTTP+SSE transport, a read-only tool filter, and an approval flow for writes are Later.
- No code is written in this phase.

| File | Role |
|------|------|
| `PHASE15_P15.1_MCP_CONNECTOR_AND_SSRF_GUARD.md` | **implemented, slices 1–6** (pass 3, 2026-12-03) P15.1 MCP connector and SSRF guard — G1–G4, D1–D6 and D8–D9, L1–L7; reverses P12.1 Q85 |
| `PHASE15_P15.2_CONNECTOR_GATEWAY.md` | **implemented, slices 1–6** (2026-12-03) P15.2 Generic connector gateway — G1–G5, D1–D12, L1–L7; extends P12.1 D1–D2 and D14; prepares P15.1 |
