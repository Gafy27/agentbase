# P20.2 — Config: one zod schema, no literals

**Goal:** every default value in the app lives in one zod schema. Code reads values from the parsed config object and never from a literal.

**Build first.** Later units add no literal because this one is already done.

## Subphases

**P20.2.1 Inventory the literals.** Record every default in code: the port (`src/api/main.ts`, `src/serve/main.ts`), the SSRF names and suffixes (`src/gateway/ssrf.ts`), the auth redirect pattern (`src/auth/auth.ts`, deleted later), the `http://localhost` base in `src/api/server.ts`, and each timeout, retry count, lease length, limit and model id. Save the list in this file's appendix so P20.2.4 can check it off.

**P20.2.2 Write `src/config.ts`.** One `z.object` with a default on every field. Fields, at minimum:
- `dataDir` (default: a `.agentbase` directory under the home directory, computed in the schema)
- `dbFile` (default: `agentbase.db` inside `dataDir`)
- `host`, `port`
- `token` (no default; `init` generates it)
- `sealKey` (no default; `init` generates it, Q6)
- `ssrf` block (`names`, `suffixes`), moved from `src/gateway/ssrf.ts`
- `timeouts`, `retries`, `leaseSeconds`, `limits`, `models`, each with its default

Export one type, `Config`, and one function, `loadConfig(path)`. It reads the file, parses it with the schema, and throws on the first bad value.

**P20.2.3 Config file rules.** The file is `config.json` in `dataDir`, created by `init` with mode `0600`. `loadConfig` refuses to read the file if its mode is looser than `0600`. Environment variables are not read (one source, Q6).

**P20.2.4 Replace each literal.** Walk the inventory from P20.2.1 and change each use to `config.<field>`. Pass `Config` down as an argument. Do not import a module-level singleton; a singleton hides the dependency.

**P20.2.5 Guard against new literals.** Add one test file, `src/config.test.ts`, that greps `src/**/*.ts` (excluding `config.ts` and test files) for numeric literals other than `0` and `1`, and for URLs and paths. The test fails on any hit. This is a review gate, not a framework.

## Done when

- `grep` for the inventory's values finds them only in `src/config.ts`.
- `src/config.test.ts` passes: it parses an empty object to the defaults, rejects a bad port, and rejects a loose file mode.
- `npm run typecheck` is green.

## Notes

- Zod 4 is already a dependency. Use `z.coerce` only at the CLI boundary, not in the file.
- Lists of model ids live in the schema as defaults. Adding a model is an edit to the config file, not a code change.

## Appendix: inventory (P20.2.1)

Status: **P20.2.2, P20.2.3 and the parse tests are done** (`src/config.ts`, `src/config.test.ts`). **P20.2.4 is not done.** Each row below still has its literal in code, and the default in `src/config.ts` is the value to move to.

| # | Config field (`src/config.ts`) | Default | Literal still in code |
|---|---|---|---|
| 1 | `port` | 3000 | `src/api/main.ts:17`, `src/serve/main.ts:20` (`PORT`, read from env) |
| 2 | `host` | 127.0.0.1 | `src/auth/auth.ts:30` (redirect pattern, deleted in P20.3) |
| 3 | `dataDir`, `dbFile` | `~/.agentbase`, `agentbase.db` | `src/cli/config.ts:23` uses `~/.config/agentbase` (CLI file, a separate decision) |
| 4 | `ssrf.names` | localhost, metadata, metadata.google.internal | `src/gateway/ssrf.ts:27` |
| 5 | `ssrf.suffixes` | .localhost, .internal | `src/gateway/ssrf.ts:29` |
| 6 | `timeouts.safetyNetMinutes` | 60 | `src/sandbox/adapter.ts:27` (`AGENTBASE_SAFETY_NET_MINUTES`) |
| 7 | `timeouts.imageBuildMinutes` | 30 | `src/sandbox/adapter.ts:29` |
| 8 | `timeouts.imageStepMinutes` | 10 | `src/sandbox/adapter.ts:31` |
| 9 | `timeouts.providerCallSeconds` | 120 | `src/sandbox/adapter.ts:35` |
| 10 | `timeouts.deviceSeconds` | 30 | `src/sandbox/adapter.ts:39` (device, deleted in P20.3) |
| 11 | `timeouts.sandboxWaitMinutes` | 10 | `src/cli/claude-shell.ts:25` (`SANDBOX_WAIT_MS`) |
| 12 | `timeouts.proxyRequestMs` | 600000 | `src/gateway/core.ts:25` (`AGENTBASE_PROXY_REQUEST_MS`) |
| 13 | `retries.turns` | 3 | `src/worker/worker.ts:28` (`AGENTBASE_TURN_ATTEMPTS`, turn path, deleted in P20.3) |
| 14 | `leaseSeconds` | 30 | `src/worker/worker.ts:22`, `src/api/server.ts:544` |
| 15 | `limits.inFlight` | 8 | `src/gateway/core.ts:23` (`AGENTBASE_PROXY_MAX_IN_FLIGHT`) |
| 16 | `limits.retryAfterSeconds` | 1 | `src/gateway/core.ts` (`AGENTBASE_PROXY_RETRY_AFTER_S`) |
| 17 | `models` | claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5 | No runtime literal today. Model ids come from the `models` table (deleted in P20.3). The ids appear only in `packages/claude/src/cli.test.ts`. |
| 18 | `token`, `sealKey` | none | `src/cli/config.ts` stores the CLI token in a file, and `src/credentials/vault.ts` reads the key from env. Both move to `config.json` in P20.2.4 (Q6). |

**Guard count (P20.2.5):** `src/config.test.ts` runs `no literal value outside the config schema` as a TODO. It scans 56 files and finds **451 hits**. Most are protocol constants (HTTP status codes, crypto sizes, regex quantifiers, unit conversions such as `60_000`), not config values. About half sit in modules P20.3 deletes. Remove the `todo` option once P20.2.4 is done, and make the protocol constants a named exception list before it is enforced.
