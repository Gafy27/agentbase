# P21.4 — Permissions

**Goal:** headless Claude asks the ACP client before running any tool outside the read-only set, and the client's mode decides.

## Steps

1. **Policy flag.** `--permissions ask` (default): default mode, read tools allowed. `edits`: accept-edits mode, same allow list. `all`: bypass mode, refused on devices.
2. **Approval round trip.** A `PreToolUse` hook (passed on the command line) writes a request file and waits for an answer file; no answer before the hook timeout means deny. Mechanism is Q4, settled by the spike; if hooks cannot block headless runs, use `--permission-prompt-tool` instead.
3. **`request_permission`.** The adapter sends two options, `allow_once` and `reject_once`. `cancelled` or a dead client denies. The server writes the answer file with write-then-rename.
4. **Mode table.** The recommended command per T3 thread mode and for Zed (design section 4.6) goes in each client's configuration page (P21.5).

The sandbox is the security boundary, not the hook. No command-pattern deny list is built; the only always-on deny is the login path.

## Done when

- A scripted client's allow, reject, cancel and timeout each end the turn correctly.
- `--permissions all` on a device is refused with its text.
- A test shows an answer written by the agent itself is accepted, and the design's "not a boundary" statement is kept in the docs.
