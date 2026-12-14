# Prompt: build a server-side terminal relay so `agentbase claude <machine>` works on every provider

Paste this into a Claude Code session opened in the agentbase repo.

---

`agentbase claude <machine>` attaches the terminal over ssh with the InstaBox SDK, so it only works on InstaBox. Replace that with a server-side relay so every provider uses the same attach path, and the CLI holds no provider keys.

The machine name in the request selects the sandbox. The server looks up the machine's provider and drives the terminal through that provider's adapter. The CLI never reads a provider key from the environment.

Work in small steps. Run `npm run typecheck` and `npm test` after each step and report the results. Do not commit.

1. **Read the current path.** Read `src/cli/claude-shell.ts`, `src/session/interactive.ts`, `src/api/server.ts`, `src/sandbox/pty.ts`, `src/sandbox/e2b.ts`, `src/sandbox/daytona.ts`, and `src/ports.ts`. Report the current `openTerminal` dispatch and what each provider's `openPty` does. Note that `src/session/interactive.ts` already returns `provider` in `SessionStart` and `src/cli/claude-shell.ts` dispatches on it. Check whether those edits are still in place and report that.

2. **Server endpoint.** Add a websocket endpoint on the existing API server, `GET /claude-session/terminal`, authenticated with the same bearer token as the other routes. Read the machine name and session id from the query. Look up the machine for the user, open its provider's pty with `openPty` from the sandbox adapter (`src/sandbox/pty.ts`), write the session's command to it, and pipe output to the socket. Frames from the client are either input bytes or a JSON resize message. Use the `ws` package that is already in `node_modules`, and add it to `package.json` only if it is not already declared there; ask me before adding any new dependency.

3. **Refuse what cannot be relayed.** If the machine's provider has no `openPty`, reply with a websocket close and a clear reason that names the provider. Do not fall back to another provider or to ssh.

4. **CLI side.** In `src/cli/claude-shell.ts`, replace the per-provider dispatch with one generic path: connect to the terminal endpoint, put the local terminal in raw mode, forward stdin and resize events, and print the remote output. Remove the `INSTABOX_API_KEY` read and the InstaBox SDK imports from this file. Keep the ssh helpers (`sshArgs`, `openSshSession`) only if something else still uses them; otherwise delete them and their test.

5. **Reconnect.** If the socket closes while the remote session is still running, reattach after a short delay, the same way the ssh loop does now. The tmux session on the sandbox keeps Claude running, so a reattach resumes it. Stop reconnecting when the server reports the sandbox is gone.

6. **Tests.** Add tests for: the endpoint refuses a bad token; the endpoint refuses a provider with no `openPty`; a resize frame reaches `openPty`'s resize; the CLI path has no provider-specific code and no environment read for a key. Use the fake sandbox adapter that `src/session/interactive.test.ts` already uses.

7. **Check it for real.** Start the server with `npm start`, then run `npm run cli -- claude e2b-dev` and `npm run cli -- claude dev`. Report what each one shows. If you cannot run one of them, say which and why.

Report what changed, what you tested, and what you could not test. Stop and ask before touching anything outside these files or adding a dependency.
