# P3.3 `agentbase cloud import`

Status: draft (2026-12-19).
Depends on: [SPEC](../../SPEC.md) §12, [P2.2](../phase-2/PHASE2_P2.2_VAULT.md), [P2.3](../phase-2/PHASE2_P2.3_PROVIDER_KEYS_AND_LOGINS.md), [P2.4](../phase-2/PHASE2_P2.4_MACHINES_ON_E2B.md), [P2.5](../phase-2/PHASE2_P2.5_GIT_CONNECTIONS.md), [P3.1](PHASE3_P3.1_CLI_SERVERS_AND_LOGIN.md).

## What we build

`agentbase cloud import [--server NAME] [--dry-run]` copies a local account into the signed-in cloud account.

1. The CLI reads `config.json` and `agentbase.db`, and lists what it will send. It asks for a yes before sending anything.
   `--dry-run` prints the list and stops.
2. For each sealed value, the CLI opens it with the local `sealKey` (`vault.open`). A value that fails to open stops the import
   before anything is sent.
3. The CLI sends the plaintext once, in `POST /import`, with the rows of `machines`, `sandbox_connections`, `subscriptions` and
   `connections` (including renewal tokens). Each secret travels as plaintext over HTTPS. The CLI refuses a non-HTTPS server.
4. The User object seals each value under the current `VAULT_KEY_ID` (P2.2) and inserts the rows in one transaction.
   The `sealKey` is never sent, so the server never holds it.

The local install is not changed.

## Rules

1. Machines are copied without `provider_sandbox_id`. A local sandbox is not adopted. The cloud creates its own on first use.
2. A name that already exists in the cloud is skipped and reported, not overwritten.
3. Sessions, turns, events and device machines are not copied.
4. Plaintext secrets never reach logs. They pass through `scrub` as any other value does (P2.2).
5. Running the import again skips everything already present.
6. If the transaction fails, nothing is stored.

## Done when

- After import, `agentbase provider list` and `connect list` on staging show the local entries, and a session on E2B starts with the imported key.
- A second import reports every row as skipped and writes nothing.
- A wrong `sealKey` stops the command before any request is sent.
- A request with a bad row leaves no imported rows behind.
- A log written during the import contains no imported secret value.
