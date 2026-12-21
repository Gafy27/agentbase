# P6.2 Quotas, rate limits and logs

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §11, [P1.2](../phase-1/PHASE1_P1.2_TOKENS_AND_SCOPES.md), [P2.4](../phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md), [P2.2](../phase-2/PHASE2_P2.2_VAULT.md).

## What we build

**Quotas**, checked in the User object. Each one is a setting with a default:

- machines
- live sandboxes
- concurrent turns
- open terminals
- API tokens

Over quota returns 429 `{ error: "quota", quota, limit }`. Quotas count what exists now. Deleting a machine frees its slot.

**Rate limits**, with Cloudflare's Rate Limiting binding, before a request reaches an object: per IP on `/auth/*`, and per
token on everything else. Over the limit returns 429 with `retry-after`. The numbers are settings.

**Logs.** One JSON line per request and per error: `{ ts, level, event, request_id, user_id, route, status, ms }`, passed
through `scrub` first. Request and response bodies are never logged. Emails are never logged. Every error the client sees
carries the `request_id` that appears in its log line.

## Done when

- The 11th machine returns 429, and deleting one lets the next one through.
- A token past its rate limit gets 429, and another token of the same user is not affected.
- A failing provider call writes one `error` line with the request id the client received.
- Every secret shape in `secret-scan.ts`, sent through a provider error, is absent from the logs.
