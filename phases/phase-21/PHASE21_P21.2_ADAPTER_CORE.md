# P21.2 — Adapter core: `agentbase acp`

**Goal:** one stdio ACP agent that works with any compliant client through the generic profile, with no client's name in the core.

## Steps

1. **Transport.** `agentbase acp --machine <name> [--client <id>] [--permissions ask|edits|all]`. JSON-RPC on stdin/stdout only; logs go to stderr and a file. Server address and owner token come from the config file.
2. **`initialize`.** Answer the client's protocol version if implemented, else the latest implemented. `agentInfo` includes the machine name. `loadSession` false; no auth methods. No network call.
3. **Capability rule.** The core reads only declared capabilities and never calls `fs/*` or `terminal/*`. A test fails if `src/acp/core/**` imports from `src/acp/profiles/**` or reads `clientInfo.name`.
4. **Project resolution** from the absolute `cwd`: git root and subfolder, normalized `origin` checked against `RepoUrl`, `HEAD` sha, pushed check, clean check. Each refusal has one text (design section 4.3).
5. **Session mapping.** The ACP session id is the server session id. `session/new` returns at once. `mcpServers` are ignored with one notice in the thread.
6. **Prompt content.** `text` and `resource_link` accepted; links under the project root become relative paths; embedded context is inlined after the secret scanner.
7. **Cancel.** `session/cancel` posts cancel, flushes pending updates, and answers `cancelled`, never an error.

## Done when

- A scripted ACP client completes initialize, new, prompt and cancel against a fake server.
- Each refusal in step 4 has a test against a real temporary git repository.
- The core-imports-no-profile test passes.

## Notes

- `src/acp/core/**` and `src/acp/profiles/**` are separate; the core does not know profiles exist.
