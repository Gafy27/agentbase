# P6.4 Load check on the paid plan

Status: draft (2026-12-19). Blocked on the launch numbers.
Depends on: [SPEC](../../SPEC.md) §11, §14, phases 1 to 5.

The earlier draft used 100 and 20 users and similar numbers that nobody chose. Those are replaced by the launch numbers the
owner gives (SPEC §14 open question). Until then this file is a plan, not a gate.

## What we build

A script in `cloud/test/load/`, run against staging on the Workers Paid plan, with E2B. It covers three things at the
launch numbers:

- API: listing machines at the expected rate.
- Turns: `agentbase run` back to back, for the expected number of users.
- Terminals: the expected number of open terminals, printing steadily.

Use test accounts. Every sandbox the test makes is deleted.

## Rules

1. Every request stays under the paid plan's CPU and subrequest limits, with half the headroom left. Read these from Workers analytics.
2. Write down the p99 CPU of a pump tick and the cost of a terminal hour. SPEC §14's pricing question needs both.

## Done when

- All cases run with no 5xx and no lost event.
- The numbers are in a results table in this file.
