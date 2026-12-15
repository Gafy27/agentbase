# ACP clients: configuration and adding a client

Any ACP client starts `agentbase acp --machine <name>` as a local stdio process. The adapter is the same for every client. What differs for a client is one profile file, in `src/acp/profiles/`. Design: [acp-integration.md](acp-integration.md), sections 5 and 9. Phase: [P21.5](../phases/phase-21/PHASE21_P21.5_PROFILES_AND_FAILURES.md).

## Configure a client

### T3 Code: one card per machine

Settings → Providers → Show more: a local ACP command. One card per machine, the executable and each argument in its own row, no shell expansion. Rows marked optional are left out unless the card needs them.

```
Executable   agentbase
Argument 1   acp
Argument 2   --machine
Argument 3   laptop-dev
Argument 4   --permissions    (optional)
Argument 5   ask              (optional)
```

Add a second card `build-box` with `build-box` in Argument 3. Same executable.

### A pinned folder: `--cwd`

A client may start the adapter from a folder that is not a repository, for example its own home folder while it checks the provider. Give the adapter a repository to use then: `--cwd <absolute path>`. A session whose folder is inside a repository still uses that repository; `--cwd` is used only when the folder is not in one.

The card to use for each thread mode (`T3_CARD` in `src/acp/profiles/t3code.ts`):

| T3 thread mode | Card | What happens |
|---|---|---|
| Supervised | `--permissions ask` | Each non-read tool opens a prompt. |
| Auto-accept edits | `--permissions ask` | T3 answers edit requests itself and prompts for the rest. |
| Auto | `--permissions ask` (`edits` also works) | T3 decides. `edits` removes the edit round trips. |
| Full access | `--permissions all` | No round trips. A separate card, because `all` is set per command. Refused on a device. |

### Zed: one custom agent per machine

Agent Settings → External Agents → Add Custom Agent. Each machine is one `agent_servers` entry. The key is the name Zed shows.

```json
{
  "agent_servers": {
    "agentbase-laptop-dev": {
      "type": "custom",
      "command": "agentbase",
      "args": ["acp", "--machine", "laptop-dev"]
    },
    "agentbase-build-box": {
      "type": "custom",
      "command": "agentbase",
      "args": ["acp", "--machine", "build-box", "--permissions", "edits"]
    }
  }
}
```

`zedAgentServers` in `src/acp/profiles/zed.ts` builds this object; a test pins its output.

### Any other ACP client

Use `command: agentbase` and `args: acp --machine <name>` in whatever form the client takes. Without `--client`, the `generic` profile applies: permissions `ask`, no client-specific behavior.

## Check a machine before a thread

```
agentbase acp --check --machine laptop-dev
```

Run it in the project folder the thread would start from. It prints the machine's state, then each failure that applies, and exits 0 only if a session could start. It sends no ACP traffic. Starting the machine's sandbox, if none runs, is part of the check, as the first turn would do it.

## Adding a client

1. **Capture its handshake.** Run the stub agent as the client's command and read what the client sends: `spike/stub-agent.ts` writes its messages to `spike/captures/` (gitignored). Note the client's protocol version, its `cwd` form, and how it shows approvals and errors.
2. **Write one profile file**, `src/acp/profiles/<id>.ts`. It exports a `ClientProfile`:

   ```ts
   export const myEditor: ClientProfile = {
     id: "my-editor",              // lowercase letters, digits, dashes; checked by zod
     preferredVersion: 1,          // optional: answered when the client asks for a version the adapter does not implement
     defaults: { permissions: "ask" },
     normalizeCwd: keepCwd,        // or a pure function of the cwd string
   };
   ```

   A profile is data and pure functions. It receives plain values and cannot reach the server, the machine or the event stream.
3. **Register it** in `src/acp/profiles/index.ts`. The `--client` enum is read from that list.
4. **Add its configuration example** to this file, the way the two above are written.

`src/acp/core/**` does not change. The boundary test (`src/acp/core/boundary.test.ts`) fails if the core imports a profile, reads a client name, or calls the client's `fs/*` or `terminal/*`. `src/acp/profiles/profile.test.ts` runs a fake profile through the core, so the core's behavior with a profile is tested without any profile of the real clients.

## Failure texts

Every client shows the same text for a cause. The texts live in `src/acp/failures.ts`; the causes are named once in `src/agent/failures.ts`. A client renders the error in its own way; the text is the same.

| Cause | Where it is found | Status |
|---|---|---|
| `command_missing` | The client's own spawn error. The check runs inside agentbase, so it cannot see this one. | Text only. |
| `server_down` | Adapter: the HTTP call does not connect. | Done. |
| `token_refused` | Adapter and check: HTTP 401. | Done. |
| `unknown_machine` | Server: no machine with the name. | Done. |
| `machine_offline` | Device runner. | Text only, until devices (P21.7). |
| `provider_down` | Server: the provider did not answer in time. The provider's message is shown. | Done. |
| `sandbox_gone` | Server: the provider removed the sandbox. | Check and turn stream. |
| `claude_missing` | Check: `claude` is not on the sandbox's PATH. | Done. |
| `login_missing` | Server: no subscription login is stored for the user. | Done. |

The adapter sends each cause as a JSON-RPC error with the internal code. No cause is sent as -32000, which ACP reserves for authentication. The project never refuses a session: a folder that is not a repository, or a repository with no commit, starts with an empty workspace. Uncommitted changes go to the sandbox as a patch on the last commit, except secret-named files and files whose changes hold a credential, which are left out and named in a message to the client.
