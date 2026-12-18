# P21.5 — Client profiles and failure states

**Goal:** T3 Code and Zed work from a documented configuration; a third client is added with one file.

## Steps

1. **Profile interface.** `ClientProfile`: `id`, `matches`, `preferredVersion`, `defaults`, `normalizeCwd`. A profile cannot reach the server, the machine or the event stream.
2. **T3 Code profile and card.** One card per machine: executable `agentbase`, args `acp --machine <name>`, optional `--permissions <value>`. Mode table from P21.4.
3. **Zed profile and entry.** One `agent_servers` entry per machine: `type: "custom"`, `command: "agentbase"`, `args`. Added through Agent Settings → External Agents → Add Custom Agent.
4. **Failure texts.** One text per cause, shared across clients: command missing, server down, token refused, unknown machine, offline, provider down, sandbox gone, Claude missing, login expired, not pushed, dirty (design section 9). Error rendering differs per client; the text does not.
5. **`agentbase acp --check --machine <name>`.** Prints machine state and each failure that applies. Exit 0 only if a session could start. No ACP traffic.
6. **Adding a client.** A guide in `docs/acp-clients.md`: capture with the stub, one profile file, one config example. A test adds a fake profile and runs the core suite unchanged.

## Done when

- By hand, in both clients: new thread, prompt, permission request, offline error.
- The fake-profile test passes with no change to `src/acp/core/**`.
