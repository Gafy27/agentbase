# Prompt: add the `device` provider to the repo CLI and local stack

Paste this into a Claude Code session opened in the agentbase repo.

---

Add the `device` provider to this repo's own code (`src/`), so `agentbase provider add device <name>` works against the local stack and a computer I own (the fitlet) can run sessions as a device. Work in the order below. Stop and ask me at any step marked **ASK**.

Background, verified before writing this:

- `npm run cli` runs `src/cli/bin.ts`. It rejects `device` today: `Invalid option: expected one of "e2b"|"daytona"|"instabox"|"freestyle"`. The list is `PROVIDERS` in `src/sandbox/record.ts:6`.
- A working device implementation exists only as built output in `packages/cli/dist/` (untracked, no source): the device branch of `providerAdd` in `dist/cli/main.js` (~line 153), `daemon` in `dist/cli/main.js`, and `dist/cli/daemon.js` (`serveDevice`). Use it as a reference for behaviour and wire shapes. Do not copy it wholesale.
- The local stack is `npm start` (`src/serve/main.ts`), on `localhost:3000`, backed by SQLite at `~/.agentbase/agentbase.db`. Its `DATABASE_URL` in `.env` is not used by the code.
- `docs/device-sandboxes.md` describes the intended flow: register on a logged-in machine, the API prints the token once, the daemon runs on the device and dials out.

Steps:

1. **Check the current state.** Run `npm run cli -- provider list` and report the output. Read `docs/device-sandboxes.md` and `packages/cli/dist/cli/daemon.js` in full. Report which parts of the device flow the server in `src/` already has, if any. Search `src/` for `device`, `daemon` and `/providers` routes and report the matches.

2. **ASK: the server side.** The device connection needs a server route and storage. If `src/` has none, tell me where it should live and what it should store (the device's name, a hashed token, the owner). Wait for my answer before writing server code.

3. **Provider list.** Add `"device"` to `PROVIDERS` in `src/sandbox/record.ts`. Check every place that switches on or validates a provider (`grep -rn "PROVIDERS\|instabox" src`) and decide for each whether `device` belongs there. Most will not. Do not add `device` to `PAIRABLE_PROVIDERS` in `src/claude/custody.ts` without asking me.

4. **CLI `provider add`.** In `src/cli/main.ts`, `providerAdd` should accept `device`. For a device, it should not ask for an API key. It should call the server, then print the token once and the command to run on the device:

   ```
   agentbase daemon --token <token>
   ```

   Follow the shape in `packages/cli/dist/cli/main.js`. Keep the token out of any file and out of logs after it is printed.

5. **CLI `daemon`.** Add a `daemon` command that reads `--token` or `AGENTBASE_DEVICE_TOKEN` (not both required), dials the configured server URL, and serves device commands. Port the behaviour from `packages/cli/dist/cli/daemon.js`. Read it fully before writing; do not guess the protocol.

6. **Tests.** Add tests next to the changed files, in the existing style (`node --test`, see `npm test`). Cover: `device` is accepted by the provider enum; `provider add device` does not prompt for a key; the token is printed once and not stored in plain text.

7. **Verify against the local stack.** Start the server with `npm start` if it is not already running (`ss -ltnp | grep 3000` first; another process may already hold the port). Then run:

   ```
   npm run cli -- provider add device fitlet
   ```

   Report the output. Do not print the token into any file. Do not commit anything.

8. **Run the repo checks.** `npm run typecheck` and `npm test`. Report the results verbatim, including failures.

Stop after step 8 and report: what changed (file list), what was verified, what was not, and what needs my decision. Do not commit.
