# P4.3 `agentbase run`

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §8, [P3.1](../phase-3/PHASE3_P3.1_CLI_SERVERS_AND_LOGIN.md), [P4.1](PHASE4_P4.1_TURNS_EVENTS_AND_GIT.md), [P4.2](PHASE4_P4.2_IDLE_PAUSE.md).

## What is wrong today

An agent in a shell can use `agentbase claude <machine>`, which needs a terminal, or ACP, which needs an editor. Neither
returns a result an agent can read.

## What we build

```
agentbase run MACHINE AGENT "PROMPT" [--session ID] [--model M] [--permissions ask|edits|all] [--json] [--timeout SECONDS]
```

1. Starts a session, unless `--session` is given.
2. Sends one turn and follows its events (4.1).
3. Prints one event per line on stdout as JSON. With `--json`, prints only the final result object.
4. Prints the session id on stderr, so the next `run` can continue the conversation.
5. Exits 0 when the turn is `done`, 1 for any other end, and 2 for a usage or auth error.
6. `--timeout` cancels the turn and exits 1.

The command behaves the same against the local server and the cloud.

## Rules

1. `run` never answers a question. A tool call outside the session's policy is denied by the sandbox hook.
2. Until approvals work in the cloud (5.2), `--permissions ask` is refused with a clear error.

## Done when

- With only `AGENTBASE_URL` and an `abk_` set, `agentbase run m claude "print 2+2"` exits 0 with the answer in its final event.
  The sandbox is paused afterwards. This is the phase 4 acceptance check.
- `--json` prints exactly one JSON object.
- A turn that fails exits 1.
