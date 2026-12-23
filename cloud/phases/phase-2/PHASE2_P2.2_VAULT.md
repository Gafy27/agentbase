# P2.2 Vault on Workers

Status: done (2026-12-20).
Depends on: [SPEC](../../SPEC.md) §5, [P2.1](PHASE2_P2.1_ROUTES_AND_ADAPTERS.md).

## What is wrong today

The vault (`src/credentials/vault.ts`) has one key and no key id. The spike's WebCrypto port (removed with `cloud-spike`; see git history)
is asynchronous, and every caller of `seal` and `open` is synchronous.

## What we build

- Port the vault to `node:crypto` AES-256-GCM, under `nodejs_compat`. This keeps it synchronous and shared. Use the
  WebCrypto port only if this fails. Then `seal` and `open` become async everywhere, as one change.
- The sealed layout stays `iv | tag | ciphertext`. The key id is never inside the blob.
- Columns `sandbox_connections`, `subscriptions`, `connections` (`sealed`, `renewal`) and `agent_sessions` (`bundle`) get
  `key_id TEXT`. `NULL` means the local install's key, so local data opens unchanged. The Worker always writes a key id.
- `VAULT_KEYS` is a secret of `{ id: base64 }` pairs. `VAULT_KEY_ID` names the key new values use.

## Rules

1. `test/fixture.json`, sealed by the Node vault, opens in the Worker with `key_id` NULL.
2. No route returns a stored secret. A test walks every route's response for sealed values.
3. Every log line passes through `scrub` (`src/credentials/secret-scan.ts`) first.

## Done when

- The fixture opens in the Worker.
- A provider key that appears in a log message is stored as `[redacted]`.
- The response test finds no sealed value in any route.
