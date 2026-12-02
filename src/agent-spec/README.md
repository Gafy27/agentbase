# P1.1 agent spec: implementation

Implements [`phases/phase-1/PHASE1_P1.1_AGENT_SPEC.md`](../../phases/phase-1/PHASE1_P1.1_AGENT_SPEC.md) (draft, pass 1). Covers the spec schema, the canonicalizer, the version id (SHA-256), and the apply service. Storage is behind the `AgentStore` interface: an in-memory store ships here, Postgres belongs to P1.2.

Run: `npm test` (46 tests) and `npm run typecheck`.

## Files

| File | Role |
|------|------|
| `schema.ts` | Parses one YAML file, validates every section, fills defaults, and returns every issue at once (D1, D3, D7) |
| `secret-scan.ts` | Flags values that look like real credentials; reports the kind, never the value (L1) |
| `canonical.ts` | Deterministic JSON and the SHA-256 version id (D4, L2) |
| `apply.ts` | Apply service: validate, hash, look up, number, insert. Retries on insert conflicts (D5, G2, G3) |
| `memory-store.ts` | In-memory `AgentStore` for tests |
| `examples/support-triage.agent.yaml` | The worked example from the spec |

## Owner gates: choices made from the spec's proposed defaults

The spec leaves these open. The code takes the proposed option so the work can proceed. Each is a single change if the owner picks otherwise.

| Gate | Choice in code |
|------|----------------|
| Q1 own format or full UAP | Own minimal format with UAP field names. The canonical digest is ours, not UAP's, so B-1 is not needed. |
| Q2 remote MCP | Kept. HTTP transport only (`transport: http`, required), https URLs only. |
| Q3 unknown fields | Rejected at every level, with the field path. |
| Q4 E2B sizes | Two prebuilt pairs: 2 vCPU with 4 GiB, and 4 vCPU with 8 GiB. cpu and memory must be set together. If neither is set, the base image's size is used (stored as `null`). |
| Q5 language | TypeScript on Node (Node 26 runs the `.ts` tests directly). Packaging and the Postgres choice are P1.2's. |

## Choices beyond the spec text

- **Placeholders.** `${NAME}` is allowed only in `mcp_servers` headers. Anywhere else it is an error.
- **Secrets.** Each declared secret needs a `used_by` entry naming a server (`mcp_servers/<name>`) whose header references it. Each `${NAME}` in a header needs a declared secret.
- **Sandbox limits.** Freestyle cpu 1 to 32, memory 1 to 64 GiB (the Pro plan's per-VM maximum), each set on its own, unset means the snapshot's size. Daytona cpu 1 to 4, memory 1 to 8 GiB, defaults 1 and 1. InstaBox pairs (2, 4), (4, 8), (8, 16), read as a 2:1 ratio, defaults 4 and 8, timeout 5 to 30 minutes. E2B timeout up to 1,440 minutes (Pro cap; Hobby is 60, and the plan is unknown at apply). Daytona timeout has no maximum (B-15). The idle timeout defaults to 10 minutes everywhere.
- **Canonical form.** Keys are sorted at every depth. The MCP server list, secrets, `used_by` and permission rules are sorted, so their order does not change the id. Instruction blocks keep their order. Instruction text is normalized to LF and trimmed.
- **YAML.** Duplicate keys and aliases are rejected. Aliases are rejected so that a repeated value cannot hide a secret.
- **Length limits.** Description 500 characters, secret description 300, rule match 500, model id and image names have patterns. These are not in the spec and are easy to change.
- **Version id.** The agent name is part of the spec, so the same content under two names has two ids. The org is not hashed; two orgs applying the same spec get the same version id, each with its own row.

## Not in this unit

- Postgres and the store (P1.2), and the HTTP API (P1.3).
- Checking that an E2B template, Daytona snapshot, InstaBox image or Freestyle snapshot exists. Apply cannot see inside an image (spec D7).
- Resolving secret values (P3.3).
- Open blockers still open: B-2 (Brainbase id scheme), B-14 (Daytona snapshot sizing), B-15 (Daytona timeout limits), B-16 (E2B minimum sizes).
