# Prompt: remove the InstaBox-only hardcoding so every provider can open a Claude session

Paste this into a Claude Code session opened in the agentbase repo.

---

`agentbase claude <machine>` only works for InstaBox machines. Remove that restriction so every provider in `PROVIDERS` (`src/sandbox/record.ts`: e2b, daytona, instabox, freestyle) can start a Claude session. Work in small steps. Run `npm run typecheck` and `npm test` after each step and report the results. Do not commit.

Known hardcoded spots, from a search of `src/` and `packages/claude/src/`. Check each one yourself before changing it, because the list may be out of date:

1. `src/session/interactive.ts` line ~65: `if (machine.provider !== "instabox") throw new ConflictError("the interactive shell is InstaBox only");`. Remove the check, and update the doc comment above `startClaudeSession` that says the machine must be InstaBox.
2. `src/cli/claude-shell.ts`: the whole attach path is InstaBox-only. It reads `INSTABOX_API_KEY`, calls `Sandbox.connect` and `sshCredentials` from `@insforge/instabox-sdk`, and runs `ssh` with a certificate. Replace it with a provider-neutral attach. Use the `openPty` method that `src/sandbox/e2b.ts` already implements as the model. Add `openPty` to the `SandboxAdapter` in `src/ports.ts` if it is not there, and implement it for each provider. Where a provider has no pty, say so in an error and do not fall back silently.
3. `src/sandbox/index.ts`: the provider list and the per-provider `list` calls are fine, but check that the attach path gets its driver the same way as every other call.
4. `src/cli/main.ts` line ~73: the usage comment names `--provider instabox`. Make it list all providers.
5. `src/config.ts` line ~46: the `instabox.template` setting is InstaBox-specific and belongs there. Leave it, but confirm nothing outside the InstaBox adapter reads it.
6. `src/sandbox/record.ts` line ~42: the InstaBox size pairs and timeout limits are per provider and should stay there. Confirm that the attach path does not read them directly.

For each provider, state how the attach works: E2B and Daytona by pty over their SDK, InstaBox by ssh or pty, Freestyle by whatever its SDK offers. Read each adapter's SDK in `node_modules` before you assume. If a provider cannot give an interactive pty, stop on that provider and tell me. Do not guess.

Acceptance check: `agentbase claude dev` works on an E2B machine and on an InstaBox machine, reconnects after an ssh or network drop where the provider supports it, and reports a clear error for a removed sandbox. Test each one. If you cannot test a provider here, say which and why.

Report what changed, what you tested, and what you could not test. Stop and ask before touching anything outside these files.
