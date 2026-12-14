# Phase 14 research index

Status: **draft** (2026-12-02). Research only; nothing here is a design decision.

**Objective:** know where a session, a turn and the CLI depend on a stored agent version, and how connections are chosen today, so [P14.1](../PHASE14_P14.1_SESSIONS_WITHOUT_AGENTS.md) and [P15.1](../../phase-15/PHASE15_P15.1_MCP_CONNECTOR_AND_SSRF_GUARD.md) rest on checked facts.

**Exit criteria:** an agent can say, with a file and line, which runtime settings come from the agent spec, how the sandbox and connections are resolved, and whether `${NAME}` secrets are ever resolved.

**Research order:** the agentbase working tree, read-only, then a local `npm test`.

| Note | Question | Status |
|------|----------|--------|
| [`CURRENT_CODE_STATE.md`](CURRENT_CODE_STATE.md) | Where does a session depend on a stored agent version, and what do the connection, gateway and harness code do with it? | **draft** (2026-12-02) |
