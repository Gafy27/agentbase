# Firecrawl's API, key and base address: what a proxy must swap and what clients accept

**Kind:** module
**Source:** Firecrawl documents read 2026-12-02: [API introduction](https://docs.firecrawl.dev/api-reference/introduction), [Authentication](https://docs.firecrawl.dev/authentication), [Firecrawl CLI](https://docs.firecrawl.dev/sdks/cli), [MCP server keys](https://docs.firecrawl.dev/mcp-server/keyless), [rate limits](https://docs.firecrawl.dev/rate-limits); sources at main: [JavaScript client](https://github.com/firecrawl/firecrawl/blob/main/apps/js-sdk/firecrawl/src/v2/client.ts), [Python client](https://github.com/firecrawl/firecrawl/blob/main/apps/python-sdk/firecrawl/client.py), [MCP server README](https://github.com/firecrawl/firecrawl-mcp-server/blob/main/README.md); Codex and Claude Code MCP settings: [Codex config reference](https://learn.chatgpt.com/docs/config-file/config-reference), [Claude Code MCP](https://code.claude.com/docs/en/mcp).
**Concerns:** the Phase 12 objective: a Firecrawl connector that keeps the key out of the sandbox.
**Verdict axis:** live
**Status:** draft

**Question:** What address and header does Firecrawl use, and can its SDKs, command line and MCP server be pointed at a proxy?

## Answer in plain language

Firecrawl's API base address is its cloud host, and every request carries the key as a bearer header. A few scrape and search routes also work without a key, and an empty bearer is rejected with a 401. A key has full access to the team that owns it. A proxy therefore swaps one header and cannot narrow what the key can do. [S]

All three clients take a custom address in the sources read. The JavaScript SDK takes an `apiUrl` option or the `FIRECRAWL_API_URL` variable. The Python SDK takes an `api_url` argument and reads only the key from the environment. The command line takes `--api-url` or `FIRECRAWL_API_URL`, documented for self-hosted use. The hosted MCP server is an HTTP endpoint that takes the key as a bearer header in the client's config, and its local server takes a custom API address in `FIRECRAWL_API_URL`. Codex's MCP settings have a bearer-token variable and header-from-environment fields; Claude Code expands environment variables in its MCP configuration. [S]

## Why it matters for this project

It sets D9: the placeholder goes in the key variable, the proxy host goes in the base address, and an MCP entry points at the proxy with the placeholder as its bearer. The Python difference means agent code must pass the address itself. [I]

## How it works

A scrape call from the SDK goes to the proxy host with a bearer placeholder; the proxy checks it, swaps the real key, and forwards to Firecrawl's host. Long crawls run as jobs that the client polls, so each call is short. The hosted MCP transport may keep session headers and event streams, which the proxy must pass unchanged. [I]

## Key findings and evidence

| Claim | Source |
|-------|--------|
| Base address is the cloud API host; bearer header on each request; a few routes work keyless; an empty bearer gives 401 | API introduction; Authentication [S] |
| A key has full access to its team | Authentication [S] |
| JavaScript SDK: `apiUrl` option, then `FIRECRAWL_API_URL`, then the cloud host | JavaScript client source [S] |
| Python SDK: `api_url` argument; the key can come from the environment, the address cannot | Python client source [S] |
| Command line: `--api-url` or `FIRECRAWL_API_URL`, for self-hosted | Firecrawl CLI page [S] |
| Hosted MCP: endpoint plus a bearer header; local MCP: `FIRECRAWL_API_URL` for a custom API | MCP keys page; MCP server README [S] |
| Codex MCP servers take a bearer variable and header-from-environment fields; Claude Code expands environment variables in MCP config | Config reference; Claude Code MCP page [S] |
| Plans set per-minute and concurrency limits; excess returns 429 | Rate limits page [S] |

## Limits and unknowns

Sources were read at the main branches, not at the versions that the base image will install. Nothing was run. Firecrawl's terms were not read (P12.1 B-90, B-91). [G]

## Research recommendation

**Recommendation:** adopt the proxy host for the API, the command line and an MCP entry; keep the local MCP server as the fallback.
**Considered:** the real key in the sandbox (rejected); Firecrawl OAuth for apps (out of scope, noted for later).
**Why / consequences:** one placeholder covers three clients; the proxy cannot limit a key's reach.
**Do not copy:** a key placed in an MCP config file or a command line.

## Technical references

### Source documentation

See the Source line.

### File map

#### P0 — read first

| File / source | What question it helps verify |
|---------------|-------------------------------|
| Authentication page | Header, keyless routes, key scope |
| JavaScript and Python client sources | Base address options |

#### Skip

| Path / source | Why it is outside this question |
|---------------|---------------------------------|
| Self-hosting guide | The design calls the cloud API |

### See also

[P12.1](../PHASE12_P12.1_CONNECTOR_PROXY.md) D9, D10; [P8.1](../../phase-8/PHASE8_P8.1_SANDBOX_PROVIDER_CONNECTIONS.md) D1.
